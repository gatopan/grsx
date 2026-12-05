# frozen_string_literal: true

module Grsx
  # Source-map patcher for safe, targeted edits to .rsx files.
  #
  # Instead of full AST→source round-trip serialization (which would lose
  # Ruby formatting, comments, and whitespace), this module patches the
  # original source at precise line/col coordinates.
  #
  # Strategy:
  # 1. Read the original .rsx source
  # 2. Locate the exact character span to replace (by line + old_value match)
  # 3. Replace only that span
  # 4. Write back — all other formatting is preserved byte-for-byte
  #
  # Usage:
  #   patcher = Grsx::SourcePatcher.new("app/views/posts/index.html.rsx")
  #   patcher.replace_text(line: 14, old_value: "Hello world", new_value: "Hola mundo")
  #   patcher.save!
  #
  class SourcePatcher
    attr_reader :path, :lines

    class PatchError < StandardError; end

    def initialize(path)
      @path = path
      @original = File.read(path)
      @lines = @original.lines.map(&:dup)
      @patches = []
    end

    # Queue a text content replacement on a specific line.
    # Validates that old_value exists on the target line before applying.
    def replace_text(line:, old_value:, new_value:)
      validate_line!(line)

      target = @lines[line - 1]
      if target.include?(old_value)
        # Exact single-line match — simple case
        @patches << { line: line, old_value: old_value, new_value: new_value, type: :text }
      else
        # Build a whitespace-flexible regex from old_value
        # "foo bar" → /foo\s+bar/ to match across newlines/indentation
        escaped_parts = old_value.split(/\s+/).map { |w| Regexp.escape(w) }
        flex_re = Regexp.new(escaped_parts.join('\s+'))

        # Try single line first with flex matching
        if (m = target.match(flex_re))
          @patches << { line: line, old_value: m[0], new_value: new_value, type: :text }
        else
          # Multi-line: join consecutive lines and flex-match
          found = false
          (2..[@lines.length - line + 1, 5].min).each do |span|
            combined = @lines[(line - 1)...(line - 1 + span)].join
            if (m = combined.match(flex_re))
              @patches << {
                line: line, span: span,
                old_value: m[0], new_value: new_value,
                type: :multiline_text,
              }
              found = true
              break
            end
          end

          unless found
            raise PatchError,
              "Text #{old_value.inspect} not found on line #{line}.\n" \
              "Line content: #{target.inspect}"
          end
        end
      end

      self
    end

    # Queue an attribute value replacement on a specific line.
    # Handles both quoted: attr="old" → attr="new"
    # and expression: attr={old} → attr={new}
    def replace_attribute(line:, attr_name:, old_value:, new_value:)
      validate_line!(line)

      target = @lines[line - 1]

      # Try quoted attribute: attr="value"
      quoted_pattern = %(#{attr_name}="#{old_value}")
      expr_pattern = %(#{attr_name}={#{old_value}})

      if target.include?(quoted_pattern)
        @patches << {
          line: line,
          old_value: quoted_pattern,
          new_value: %(#{attr_name}="#{new_value}"),
          type: :attribute,
        }
      elsif target.include?(expr_pattern)
        @patches << {
          line: line,
          old_value: expr_pattern,
          new_value: %(#{attr_name}="#{new_value}"),
          type: :attribute,
        }
      elsif old_value.to_s.empty?
        # Brand new attribute: append before the end of the tag opening.
        # This is a bit heuristic safely assuming the tag starts on this line.
        if target =~ /<[a-zA-Z0-9:]+\s*/
          @patches << {
            line: line,
            old_value: ">",
            new_value: %( #{attr_name}="#{new_value}">),
            type: :attribute,
          }
        else
          raise PatchError, "Could not find tag start on line #{line} to add attribute #{attr_name}."
        end
      else
        raise PatchError,
          "Attribute #{attr_name}=#{old_value.inspect} not found on line #{line}.\n" \
          "Line content: #{target.inspect}"
      end

      self
    end

    # Queue an element duplication.
    # Copies the line range [line, end_line] and inserts it after end_line.
    def duplicate_element(line:, end_line:)
      validate_line!(line)
      validate_line!(end_line)
      @patches << { line: line, end_line: end_line, type: :duplicate }
      self
    end

    # Queue an element deletion.
    # Removes the line range [line, end_line].
    def delete_element(line:, end_line:)
      validate_line!(line)
      validate_line!(end_line)
      @patches << { line: line, end_line: end_line, type: :delete }
      self
    end

    # Return the raw string content for a given line range.
    def read_range(line:, end_line:)
      validate_line!(line)
      validate_line!(end_line)
      @lines[(line - 1)...end_line].join
    end

    # Replace a multi-line range with the provided content.
    def replace_range(line:, end_line:, content:)
      validate_line!(line)
      validate_line!(end_line)
      @patches << { line: line, end_line: end_line, content: content, type: :replace_range }
      self
    end

    # Queue an element insertion.
    # Inserts the given RSX content after the specified line.
    def insert_after(line:, content:)
      validate_line!(line)
      @patches << { line: line, content: content, type: :insert }
      self
    end

    # Apply all queued patches and write the file.
    # Returns the new source content.
    def save!
      apply_patches!
      result = @lines.join
      File.write(@path, result)
      result
    end

    # Apply patches without writing (for preview/testing).
    def preview
      working = @lines.map(&:dup)
      apply_to!(working)
      working.join
    end

    # Validate that the patched source still parses as valid RSX.
    def validate!
      patched_source = preview
      Parser.new(patched_source, resolver: Grsx.resolver).parse
      true
    rescue Grsx::SyntaxError => e
      raise PatchError, "Patch produces invalid RSX: #{e.message}"
    end

    private

    def validate_line!(line)
      if line < 1 || line > @lines.length
        raise PatchError, "Line #{line} out of range (1..#{@lines.length})"
      end
    end

    def apply_patches!
      apply_to!(@lines)
    end

    def apply_to!(lines)
      # Apply bottom-up so line numbers stay stable
      @patches.sort_by { |p| [-p[:line]] }.each do |patch|
        idx = patch[:line] - 1

        case patch[:type]
        when :multiline_text
          span = patch[:span]
          combined = lines[idx...(idx + span)].join
          replaced = combined.sub(patch[:old_value], patch[:new_value])
          lines[idx] = replaced
          lines.slice!(idx + 1, span - 1)
        when :duplicate
          span = patch[:end_line] - patch[:line] + 1
          block = lines[idx...(idx + span)].join
          # Insert after the block. We use end_line index.
          # Note: idx is 0-indexed, so end_line - 1 + 1 = end_line
          lines.insert(patch[:end_line], block)
        when :delete
          span = patch[:end_line] - patch[:line] + 1
          lines.slice!(idx, span)
        when :replace_range
          span = patch[:end_line] - patch[:line] + 1
          content = patch[:content]
          content += "\n" unless content.end_with?("\n")
          lines[idx] = content
          lines.slice!(idx + 1, span - 1)
        when :insert
          content = patch[:content]
          content += "\n" unless content.end_with?("\n")
          lines.insert(idx + 1, content)
        else
          lines[idx] = lines[idx].sub(patch[:old_value], patch[:new_value])
        end
      end
    end
  end
end
