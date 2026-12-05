# frozen_string_literal: true

module Grsx
  # AST walker that extracts editable regions from parsed RSX source.
  #
  # Used by the WYSIWYG editor to:
  # 1. Map rendered HTML elements back to their .rsx source lines
  # 2. Identify which nodes contain editable text or attributes
  # 3. Expose component metadata (props, slots) for prop editors
  #
  # Usage:
  #   inspector = Grsx::Inspector.new(source)
  #   inspector.editable_nodes
  #   # => [{ type: :text, line: 14, col: 5, content: "Hello world", ... }, ...]
  #
  class Inspector
    attr_reader :ast, :source

    def initialize(source, resolver: nil)
      @source = source
      @source_lines = source.lines
      @resolver = resolver || Grsx.resolver
      @ast = Parser.new(source, resolver: @resolver).parse
    end

    # Returns all editable regions with their source coordinates.
    # Each entry is a Hash:
    #   { type:, line:, col:, content:, tag_name:, parent_tag:, editable: }
    def editable_nodes
      @editable_nodes ||= walk(@ast).compact
    end

    # Returns a flat JSON-safe map for the Stimulus controller.
    def to_json_map
      editable_nodes.map.with_index do |node, i|
        node.merge(id: "rsx-node-#{i}")
      end
    end

    # Introspect a component class for its props and slots.
    def self.component_schema(klass)
      return nil unless klass.respond_to?(:_declared_props) && klass._declared_props

      props = klass._declared_props
      slots = if klass.instance_methods.any? { |m| m.to_s.start_with?("with_") }
        klass.instance_methods
          .select { |m| m.to_s.start_with?("with_") }
          .map { |m| m.to_s.delete_prefix("with_").to_sym }
      else
        []
      end

      {
        name:     klass.name,
        required: props[:required],
        defaults: props[:defaults],
        slots:    slots,
      }
    end

    private

    def walk(nodes, parent_tag: nil)
      nodes.flat_map do |node|
        case node
        when AST::Text
          [{
            type:       :text,
            line:       node.location.line,
            col:        node.location.col,
            content:    node.content,
            parent_tag: parent_tag,
            editable:   :text,
          }]
        when AST::Tag
          entries = []
          entries << {
            type:       :tag,
            line:       node.location.line,
            end_line:   node.end_line || node.location.line,
            tag_name:   node.name,
            kind:       node.kind,
            parent_tag: parent_tag,
            editable:   :structure
          }

          # Static attributes are editable
          node.attrs.each do |attr|
            next if attr.splat
            next unless attr.value&.static?

            entries << {
              type:       :attribute,
              line:       (attr.location || node.location).line,
              col:        (attr.location || node.location).col,
              tag_name:   node.name,
              attr_name:  attr.name,
              content:    attr.value.source,
              parent_tag: parent_tag,
              editable:   :attribute,
            }
          end

          # Recurse into children
          entries + walk(node.children, parent_tag: node.name)

        when AST::Fragment
          entries = [{
            type:       :fragment,
            line:       node.location.line,
            end_line:   node.end_line || node.location.line,
            parent_tag: parent_tag,
            editable:   :structure
          }]
          entries + walk(node.children, parent_tag: parent_tag)

        when AST::BlockExpr
          entries = [{
            type:       :block_expr,
            line:       node.location.line,
            end_line:   node.end_line || node.location.line,
            preamble:   node.preamble,
            parent_tag: parent_tag,
            editable:   :structure
          }]
          entries + walk(node.children, parent_tag: parent_tag)

        when AST::Expr, AST::RubyCode
          # Detect editable string arguments in common Rails helpers:
          #   link_to 'Text', ...
          #   button_to 'Text', ...
          #   form.label :field, "Label", ...
          #   form.submit "Button Text", ...
          if node.is_a?(AST::Expr) && node.location
            src = node.source.strip

            # Pattern 1: link_to / button_to first string arg
            link_match = src.match(/\A(link_to|button_to)\s*\(?['"](.+?)['"]\s*,/)

            # Pattern 2: form.label :sym, "Label"
            label_match = src.match(/\A\w+\.label\s*\(\s*:\w+\s*,\s*['"](.+?)['"]/)

            # Pattern 3: form.submit "Text"
            submit_match = src.match(/\A\w+\.submit\s*\(\s*['"](.+?)['"]/)

            if link_match
              [{
                type:       :link_text,
                line:       node.location.line,
                col:        node.location.col,
                content:    link_match[2],
                helper:     link_match[1],
                parent_tag: parent_tag,
                editable:   :link_text,
              }]
            elsif label_match
              [{
                type:       :link_text,
                line:       node.location.line,
                col:        node.location.col,
                content:    label_match[1],
                helper:     "form.label",
                parent_tag: parent_tag,
                editable:   :link_text,
              }]
            elsif submit_match
              [{
                type:       :link_text,
                line:       node.location.line,
                col:        node.location.col,
                content:    submit_match[1],
                helper:     "form.submit",
                parent_tag: parent_tag,
                editable:   :link_text,
              }]
            else
              []
            end
          else
            []
          end
        else
          []
        end
      end
    end
  end
end
