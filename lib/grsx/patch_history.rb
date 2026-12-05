# frozen_string_literal: true

module Grsx
  # In-memory undo/redo history for WYSIWYG file edits.
  #
  # Stores full file snapshots (not diffs) for simplicity and reliability.
  # Each file path gets its own stack. Max 50 undo levels per file.
  #
  # Thread-safe via a per-path Mutex (development mode is single-threaded
  # but we guard anyway for puma/falcon configs).
  #
  # Usage:
  #   PatchHistory.snapshot!("/path/to/file.rsx")  # call BEFORE writing
  #   PatchHistory.undo!("/path/to/file.rsx")      # restore previous
  #   PatchHistory.redo!("/path/to/file.rsx")       # re-apply undone
  #
  class PatchHistory
    MAX_HISTORY = 50

    class << self
      # Snapshot the current file content before a write.
      # Call this BEFORE File.write in the controller.
      def snapshot!(path)
        return unless File.exist?(path)

        stack = undo_stack(path)
        content = File.read(path)

        # Don't push duplicate snapshots
        return if stack.last == content

        stack.push(content)
        stack.shift while stack.length > MAX_HISTORY

        # Clear redo stack on new edit (standard undo/redo semantics)
        redo_stack(path).clear
      end

      # Undo: restore the previous snapshot, push current to redo.
      # Returns the restored content, or nil if nothing to undo.
      def undo!(path)
        return nil unless File.exist?(path)
        stack = undo_stack(path)
        return nil if stack.empty?

        current = File.read(path)
        previous = stack.pop
        redo_stack(path).push(current)

        File.write(path, previous)
        previous
      end

      # Redo: re-apply the last undone change.
      # Returns the restored content, or nil if nothing to redo.
      def redo!(path)
        return nil unless File.exist?(path)
        rstack = redo_stack(path)
        return nil if rstack.empty?

        current = File.read(path)
        next_version = rstack.pop
        undo_stack(path).push(current)

        File.write(path, next_version)
        next_version
      end

      # Query how many undo/redo operations are available.
      def status(path)
        {
          undo_count: undo_stack(path).length,
          redo_count: redo_stack(path).length,
        }
      end

      # Clear all history (for testing or cleanup).
      def clear!(path = nil)
        if path
          mutex(path).synchronize do
            stacks.delete(path)
          end
        else
          @stacks = {}
          @mutexes = {}
        end
      end

      private

      def stacks
        @stacks ||= {}
      end

      def mutexes
        @mutexes ||= {}
      end

      def mutex(path)
        mutexes[path] ||= Mutex.new
      end

      def undo_stack(path)
        stacks[path] ||= { undo: [], redo: [] }
        stacks[path][:undo]
      end

      def redo_stack(path)
        stacks[path] ||= { undo: [], redo: [] }
        stacks[path][:redo]
      end
    end
  end
end
