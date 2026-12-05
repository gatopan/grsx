# frozen_string_literal: true

module Grsx
  # Development-only controller for inline WYSIWYG editing of .rsx templates.
  #
  # Served by the GRSX engine — no host app controller needed.
  # Guarded by Rails.env.development? — zero production surface.
  #
  class WysiwygController < ActionController::Base
    before_action :require_development!
    before_action :resolve_path!, except: [:component_schema, :list_components]

    # Snapshot before every mutating action for undo support
    before_action :snapshot_for_undo!, only: [:update, :update_styles]

    # GET /grsx/wysiwyg/inspect?path=app/views/public/pages/home.html.rsx
    def inspect
      source = File.read(@resolved_path)
      inspector = Grsx::Inspector.new(source)
      render json: {
        path: @safe_path,
        nodes: inspector.to_json_map,
        source_lines: source.lines.count,
      }
    end

    # PATCH /grsx/wysiwyg/update
    #
    # Params:
    #   path:      "app/views/public/pages/home.html.rsx"
    #   line:      14
    #   old_value: "Hello world"
    #   new_value: "Hola mundo"
    #   edit_type: "text" | "attribute"
    #   attr_name: "class" (only for attribute edits)
    #
    def update
      patcher = Grsx::SourcePatcher.new(@resolved_path)

      if params[:edit_type] == "attribute"
        patcher.replace_attribute(
          line:      params[:line].to_i,
          attr_name: params[:attr_name],
          old_value: params[:old_value],
          new_value: params[:new_value],
        )
      else
        patcher.replace_text(
          line:      params[:line].to_i,
          old_value: params[:old_value],
          new_value: params[:new_value],
        )
      end

      patcher.validate!
      new_source = patcher.save!

      render json: {
        success: true,
        path: @safe_path,
        source_lines: new_source.lines.count,
        message: "Updated #{@safe_path}:#{params[:line]}",
        history: Grsx::PatchHistory.status(@resolved_path),
      }
    rescue Grsx::SourcePatcher::PatchError => e
      render json: { success: false, error: e.message }, status: :unprocessable_entity
    end

    # GET /grsx/wysiwyg/styles?path=...&line=14&class_string=mt-3+bg-primary
    def styles
      class_string = params[:class_string].to_s
      breakdown = Grsx::StyleInspector.classify(class_string)
      categories = Grsx::StyleInspector.categories

      render json: {
        path: @safe_path,
        line: params[:line].to_i,
        class_string: class_string,
        classes: breakdown,
        categories: categories,
      }
    end

    # PATCH /grsx/wysiwyg/update_styles
    #
    # Params:
    #   path:       "app/views/public/pages/home.html.rsx"
    #   line:       14
    #   action:     "add" | "remove" | "swap"
    #   class_name: "mt-5"            (for add/remove)
    #   old_class:  "mt-3"            (for swap)
    #   new_class:  "mt-5"            (for swap)
    #   attr_name:  "class"           (default)
    #
    def update_styles
      patcher = Grsx::SourcePatcher.new(@resolved_path)
      line = params[:line].to_i
      source_line = File.readlines(@resolved_path)[line - 1]
      attr_name = params[:attr_name] || "class"

      # Extract current class string from the line
      current_classes = extract_class_value(source_line, attr_name)
      unless current_classes
        return render json: { success: false, error: "No #{attr_name} attribute found on line #{line}" },
               status: :unprocessable_entity
      end

      new_classes = case params[:style_action]
      when "add"
        Grsx::StyleInspector.add_class(current_classes, params[:class_name])
      when "remove"
        Grsx::StyleInspector.remove_class(current_classes, params[:class_name])
      when "swap"
        Grsx::StyleInspector.swap_class(current_classes, params[:old_class], params[:new_class])
      else
        return render json: { success: false, error: "Unknown action: #{params[:style_action]}" },
               status: :unprocessable_entity
      end

      patcher.replace_attribute(
        line:      line,
        attr_name: attr_name,
        old_value: current_classes,
        new_value: new_classes,
      )

      patcher.validate!
      new_source = patcher.save!

      render json: {
        success: true,
        path: @safe_path,
        line: line,
        old_classes: current_classes,
        new_classes: new_classes,
        breakdown: Grsx::StyleInspector.classify(new_classes),
        message: "Styles updated on #{@safe_path}:#{line}",
        history: Grsx::PatchHistory.status(@resolved_path),
      }
    rescue Grsx::SourcePatcher::PatchError => e
      render json: { success: false, error: e.message }, status: :unprocessable_entity
    end

    # POST /grsx/wysiwyg/duplicate
    # Params: path, line, end_line
    def duplicate
      Grsx::PatchHistory.snapshot!(@resolved_path)
      patcher = Grsx::SourcePatcher.new(@resolved_path)
      patcher.duplicate_element(line: params[:line].to_i, end_line: params[:end_line].to_i)
      patcher.validate!
      new_source = patcher.save!

      render json: {
        success: true,
        path: @safe_path,
        source_lines: new_source.lines.count,
        message: "Duplicated lines #{params[:line]}-#{params[:end_line]}",
        history: Grsx::PatchHistory.status(@resolved_path),
      }
    rescue Grsx::SourcePatcher::PatchError => e
      render json: { success: false, error: e.message }, status: :unprocessable_entity
    end

    # DELETE /grsx/wysiwyg/delete
    # Params: path, line, end_line
    def delete
      Grsx::PatchHistory.snapshot!(@resolved_path)
      patcher = Grsx::SourcePatcher.new(@resolved_path)
      patcher.delete_element(line: params[:line].to_i, end_line: params[:end_line].to_i)
      patcher.validate!
      new_source = patcher.save!

      render json: {
        success: true,
        path: @safe_path,
        source_lines: new_source.lines.count,
        message: "Deleted lines #{params[:line]}-#{params[:end_line]}",
        history: Grsx::PatchHistory.status(@resolved_path),
      }
    rescue Grsx::SourcePatcher::PatchError => e
      render json: { success: false, error: e.message }, status: :unprocessable_entity
    end

    # POST /grsx/wysiwyg/insert
    # Params: path, line, content
    def insert
      Grsx::PatchHistory.snapshot!(@resolved_path)
      patcher = Grsx::SourcePatcher.new(@resolved_path)
      patcher.insert_after(line: params[:line].to_i, content: params[:content])
      patcher.validate!
      new_source = patcher.save!

      render json: {
        success: true,
        path: @safe_path,
        source_lines: new_source.lines.count,
        message: "Inserted content after line #{params[:line]}",
        history: Grsx::PatchHistory.status(@resolved_path),
      }
    rescue Grsx::SourcePatcher::PatchError => e
      render json: { success: false, error: e.message }, status: :unprocessable_entity
    end

    # POST /grsx/wysiwyg/undo?path=...
    def undo
      restored = Grsx::PatchHistory.undo!(@resolved_path)
      if restored
        render json: {
          success: true,
          path: @safe_path,
          message: "Undid last change to #{@safe_path}",
          source_lines: restored.lines.count,
          history: Grsx::PatchHistory.status(@resolved_path),
        }
      else
        render json: { success: false, error: "Nothing to undo" }, status: :unprocessable_entity
      end
    end

    # POST /grsx/wysiwyg/redo?path=...
    def redo
      restored = Grsx::PatchHistory.redo!(@resolved_path)
      if restored
        render json: {
          success: true,
          path: @safe_path,
          message: "Redid last change to #{@safe_path}",
          source_lines: restored.lines.count,
          history: Grsx::PatchHistory.status(@resolved_path),
        }
      else
        render json: { success: false, error: "Nothing to redo" }, status: :unprocessable_entity
      end
    end

    # GET /grsx/wysiwyg/history?path=...
    def history_status
      render json: {
        path: @safe_path,
        history: Grsx::PatchHistory.status(@resolved_path),
      }
    end

    # POST /grsx/wysiwyg/extract_component
    # Params: path, line, name
    def extract_component
      component_name = params[:name].to_s.strip
      if component_name.blank?
        return render json: { success: false, error: "Component name is required" }, status: :unprocessable_entity
      end

      # Default to a components directory in app/views/
      view_path = Rails.root.join("app/views/components/_#{component_name}.html.rsx")
      if File.exist?(view_path)
        return render json: { success: false, error: "Component _#{component_name}.html.rsx already exists" }, status: :unprocessable_entity
      end

      Grsx::PatchHistory.snapshot!(@resolved_path)
      patcher = Grsx::SourcePatcher.new(@resolved_path)
      
      # We need the AST to find the node's true end_line 
      source = File.read(@resolved_path)
      ast = Grsx::Parser.new(source, resolver: Grsx.resolver).parse
      node = ast.descendants.find { |n| n.line == params[:line].to_i }

      unless node
        return render json: { success: false, error: "Node not found at line #{params[:line]}" }, status: :not_found
      end

      line_num = node.line
      end_line = node.end_line || line_num

      extracted_html = patcher.read_range(line: line_num, end_line: end_line)
      render_call = %({render "components/#{component_name}"})

      patcher.replace_range(line: line_num, end_line: end_line, content: render_call)
      patcher.validate!

      # Save the new component file
      FileUtils.mkdir_p(File.dirname(view_path))
      File.write(view_path, extracted_html)

      # Save the original file with the render call
      patcher.save!

      render json: {
        success: true,
        path: @safe_path,
        message: "Extracted component to app/views/components/_#{component_name}.html.rsx",
        history: Grsx::PatchHistory.status(@resolved_path),
      }
    rescue Grsx::SourcePatcher::PatchError, Grsx::SyntaxError => e
      # Clean up if we failed midway
      File.delete(view_path) if defined?(view_path) && File.exist?(view_path)
      render json: { success: false, error: e.message }, status: :unprocessable_entity
    end

    # GET /grsx/wysiwyg/component_schema?class=CardComponent
    def component_schema
      klass = params[:class].safe_constantize
      unless klass && klass < Grsx::PhlexComponent
        return render json: { error: "Not a GRSX component" }, status: :not_found
      end

      schema = Grsx::Inspector.component_schema(klass)
      render json: schema
    end

    # GET /grsx/wysiwyg/components
    # Lists all PhlexComponent descendants with their schemas.
    def list_components
      components = Grsx::PhlexComponent.all_descendants.filter_map do |klass|
        schema = Grsx::Inspector.component_schema(klass)
        next unless klass.name # skip anonymous classes

        {
          name: klass.name,
          short_name: klass.name.demodulize,
          props: schema ? { required: schema[:required], defaults: schema[:defaults] } : { required: [], defaults: {} },
          slots: schema ? schema[:slots] : [],
          has_template: !!(klass.respond_to?(:rsx_template_path) && klass.rsx_template_path),
        }
      end.uniq { |c| c[:name] }.sort_by { |c| c[:name] }

      render json: { components: components }
    end

    private

    def snapshot_for_undo!
      Grsx::PatchHistory.snapshot!(@resolved_path)
    end

    def require_development!
      unless ::Rails.env.development?
        render json: { error: "WYSIWYG is development-only" }, status: :forbidden
      end
    end

    def resolve_path!
      @safe_path = params[:path].to_s

      unless @safe_path.match?(%r{\Aapp/(views|components)/}) && @safe_path.end_with?(".rsx")
        return render json: { error: "Invalid path" }, status: :forbidden
      end

      if @safe_path.include?("..") || @safe_path.include?("\0")
        return render json: { error: "Invalid path" }, status: :forbidden
      end

      @resolved_path = ::Rails.root.join(@safe_path).to_s

      unless File.exist?(@resolved_path)
        render json: { error: "File not found" }, status: :not_found
      end
    end

    def extract_class_value(line_content, attr_name)
      # Match class="..." or class='...'
      match = line_content.match(/#{Regexp.escape(attr_name)}="([^"]*)"/)
      match ||= line_content.match(/#{Regexp.escape(attr_name)}='([^']*)'/)
      match&.[](1)
    end
  end
end
