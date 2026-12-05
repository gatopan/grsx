# frozen_string_literal: true

module Grsx
  module Rails
    # Rack middleware that auto-injects WYSIWYG CSS + JS into HTML responses.
    #
    # Replaces the need for the host app to add anything to its layout.
    # Injection targets:
    #   1. <style> tag (inlined CSS) before </head>
    #   2. <script> tag (inlined JS) before </body>
    #   3. data-grsx-wysiwyg-path attribute on <main> tags
    #
    # Only active in development (guarded by engine initializer).
    #
    class WysiwygInjector
      def initialize(app)
        @app = app
      end

      def call(env)
        status, headers, response = @app.call(env)

        # Only inject into successful HTML responses
        if status == 200 && html_response?(headers)
          body = extract_body(response)
          if body && body.include?("</head>") && body.include?("</body>")
            # Determine the RSX template path from the request
            rsx_path = detect_rsx_path(env)

            # Inject CSS before </head>
            body = body.sub("</head>", "#{css_tag}\n</head>")

            # Inject data attribute on <main> tag
            if rsx_path && body.include?("<main")
              body = body.sub(/<main([^>]*)>/) do
                attrs = $1
                if attrs.include?("data-grsx-wysiwyg-path")
                  "<main#{attrs}>"
                else
                  "<main#{attrs} data-grsx-wysiwyg-path=\"#{rsx_path}\">"
                end
              end
            end

            # Inject JS before </body>
            body = body.sub("</body>", "#{js_tag}\n</body>")

            headers["Content-Length"] = body.bytesize.to_s
            response = [body]
          end
        end

        [status, headers, response]
      end

      private

      def html_response?(headers)
        content_type = headers["Content-Type"] || headers["content-type"] || ""
        content_type.include?("text/html")
      end

      def extract_body(response)
        body = +""
        response.each { |chunk| body << chunk }
        body
      rescue
        nil
      end

      def detect_rsx_path(env)
        # The ActionController sets these after routing
        controller = env["action_controller.instance"]
        return nil unless controller

        # Try to find the RSX template that was rendered
        template_path = controller.instance_variable_get(:@_rendered_template_path) rescue nil
        return template_path if template_path&.end_with?(".rsx")

        # Fallback: construct from controller/action
        ctrl_path = controller.controller_path rescue nil
        action = controller.action_name rescue nil
        return nil unless ctrl_path && action

        candidates = [
          "app/views/#{ctrl_path}/#{action}.html.rsx",
          "app/views/#{ctrl_path}/#{action}.rsx",
        ]
        root = ::Rails.root.to_s
        candidates.find { |c| File.exist?(File.join(root, c)) }
      end

      def css_tag
        css_path = File.join(Grsx::Rails::Engine.root, "app/assets/stylesheets/grsx/wysiwyg.css")
        if File.exist?(css_path)
          css = File.read(css_path)
          "<style data-grsx-wysiwyg>#{css}</style>"
        else
          ""
        end
      end

      def js_tag
        js_files = [
          File.join(Grsx::Rails::Engine.root, "app/assets/javascripts/grsx/wysiwyg.js"),
          File.join(Grsx::Rails::Engine.root, "app/assets/javascripts/grsx/motion.js")
        ]
        
        js_combined = js_files.map do |path|
          File.exist?(path) ? File.read(path) : ""
        end.join("\n")

        if js_combined.strip.empty?
          ""
        else
          "<script data-grsx-wysiwyg>#{js_combined}</script>"
        end
      end
    end
  end
end
