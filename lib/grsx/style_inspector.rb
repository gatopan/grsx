# frozen_string_literal: true

module Grsx
  # Maps CSS class strings to framework utilities (Bootstrap 5, Tailwind)
  # and provides a mutation API for the WYSIWYG style editor.
  #
  # Usage:
  #   Grsx::StyleInspector.classify("mt-3 bg-primary text-white d-flex")
  #   # => [
  #   #   { class: "mt-3", framework: :bootstrap, category: :spacing, ... },
  #   #   { class: "bg-primary", framework: :bootstrap, category: :color, ... },
  #   # ]
  #
  #   Grsx::StyleInspector.swap_class("mt-3 p-2", "mt-3", "mt-5")
  #   # => "mt-5 p-2"
  #
  class StyleInspector
    # ── Class Mutation API ──────────────────────────────────────────

    def self.add_class(class_string, new_class)
      classes = class_string.split
      return class_string if classes.include?(new_class)
      (classes + [new_class]).join(" ")
    end

    def self.remove_class(class_string, target_class)
      class_string.split.reject { |c| c == target_class }.join(" ")
    end

    def self.swap_class(class_string, old_class, new_class)
      class_string.split.map { |c| c == old_class ? new_class : c }.join(" ")
    end

    # ── Classification ─────────────────────────────────────────────

    def self.classify(class_string)
      class_string.to_s.split.map { |cls| classify_single(cls) }
    end

    def self.classify_single(cls)
      bs = BOOTSTRAP_MAP[cls] || match_bootstrap_pattern(cls)
      return bs.merge(class: cls, framework: :bootstrap) if bs

      tw = match_tailwind_pattern(cls)
      return tw.merge(class: cls, framework: :tailwind) if tw

      { class: cls, framework: :custom, category: :unknown, property: nil, value: nil }
    end

    # ── Categories for the UI ──────────────────────────────────────

    def self.categories
      {
        spacing:    { label: "Spacing",    icon: "↔" },
        display:    { label: "Display",    icon: "▦" },
        flex:       { label: "Flexbox",    icon: "⇔" },
        grid:       { label: "Grid",       icon: "▦" },
        typography: { label: "Typography", icon: "A" },
        color:      { label: "Colors",     icon: "◉" },
        border:     { label: "Borders",    icon: "▢" },
        sizing:     { label: "Sizing",     icon: "⬜" },
        position:   { label: "Position",   icon: "⊞" },
        visibility: { label: "Visibility", icon: "👁" },
        shadow:     { label: "Shadow",     icon: "◫" },
        overflow:   { label: "Overflow",   icon: "⊟" },
        unknown:    { label: "Custom",     icon: "✱" },
      }
    end

    # ── Suggest completions for auto-complete ──────────────────────

    def self.suggest(prefix, framework: nil, category: nil, limit: 20)
      source = BOOTSTRAP_MAP
      results = source.each_with_object([]) do |(cls, meta), acc|
        next unless cls.start_with?(prefix)
        next if framework && meta[:framework] != framework
        next if category && meta[:category] != category
        acc << meta.merge(class: cls, framework: :bootstrap)
      end
      results.first(limit)
    end

    private

    # ── Bootstrap 5 Pattern Matching ───────────────────────────────

    SPACING_SCALE = {
      "0" => "0", "1" => "0.25rem", "2" => "0.5rem",
      "3" => "1rem", "4" => "1.5rem", "5" => "3rem", "auto" => "auto",
    }.freeze

    def self.match_bootstrap_pattern(cls)
      # Spacing: m-*, mt-*, mb-*, ms-*, me-*, mx-*, my-*, p-*, pt-*, etc.
      if (m = cls.match(/\A([mp])([tbsexy]?)-(\d|auto)\z/))
        prop_prefix = m[1] == "m" ? "margin" : "padding"
        side = { "t" => "-top", "b" => "-bottom", "s" => "-start", "e" => "-end",
                 "x" => "-inline", "y" => "-block", "" => "" }[m[2]]
        value = SPACING_SCALE[m[3]] || m[3]
        return { category: :spacing, property: "#{prop_prefix}#{side}", value: value }
      end

      # Display: d-*
      if (m = cls.match(/\Ad-(none|inline|inline-block|block|grid|table|flex|inline-flex)\z/))
        return { category: :display, property: "display", value: m[1] }
      end

      # Responsive display: d-{bp}-*
      if (m = cls.match(/\Ad-(sm|md|lg|xl|xxl)-(none|inline|inline-block|block|grid|table|flex|inline-flex)\z/))
        return { category: :display, property: "display", value: "#{m[2]} @#{m[1]}" }
      end

      # Flex: flex-*, align-*, justify-*, gap-*
      if cls.start_with?("flex-")
        return { category: :flex, property: "flex", value: cls.delete_prefix("flex-") }
      end
      if cls.start_with?("align-items-", "align-self-", "align-content-")
        return { category: :flex, property: cls.split("-")[0..1].join("-"), value: cls.split("-")[2..].join("-") }
      end
      if cls.start_with?("justify-content-")
        return { category: :flex, property: "justify-content", value: cls.delete_prefix("justify-content-") }
      end
      if (m = cls.match(/\Agap-(\d)\z/))
        return { category: :flex, property: "gap", value: SPACING_SCALE[m[1]] || m[1] }
      end

      # Typography: fw-*, fs-*, text-*, lh-*
      if cls.start_with?("fw-")
        return { category: :typography, property: "font-weight", value: cls.delete_prefix("fw-") }
      end
      if cls.start_with?("fs-")
        return { category: :typography, property: "font-size", value: cls.delete_prefix("fs-") }
      end
      if cls.start_with?("lh-")
        return { category: :typography, property: "line-height", value: cls.delete_prefix("lh-") }
      end
      if cls.match?(/\Atext-(start|center|end|wrap|nowrap|break|truncate|uppercase|lowercase|capitalize)\z/)
        return { category: :typography, property: "text", value: cls.delete_prefix("text-") }
      end

      # Colors: text-*, bg-*
      if cls.match?(/\Atext-(primary|secondary|success|danger|warning|info|light|dark|muted|white|body|body-emphasis|body-secondary|body-tertiary)\z/)
        return { category: :color, property: "color", value: "var(--bs-#{cls.delete_prefix("text-")})" }
      end
      if cls.match?(/\Abg-(primary|secondary|success|danger|warning|info|light|dark|body|transparent|body-secondary|body-tertiary)\z/)
        return { category: :color, property: "background", value: "var(--bs-#{cls.delete_prefix("bg-")})" }
      end

      # Borders: border-*, rounded-*
      if cls.start_with?("border")
        return { category: :border, property: "border", value: cls }
      end
      if cls.start_with?("rounded")
        return { category: :border, property: "border-radius", value: cls }
      end

      # Sizing: w-*, h-*, min-*, max-*
      if cls.match?(/\A[wh]-(25|50|75|100|auto)\z/)
        prop = cls[0] == "w" ? "width" : "height"
        return { category: :sizing, property: prop, value: cls.split("-").last }
      end
      if cls.start_with?("min-vw-", "min-vh-", "max-vw-", "max-vh-", "vw-", "vh-")
        return { category: :sizing, property: cls.split("-")[0..-2].join("-"), value: cls.split("-").last }
      end

      # Position: position-*, top-*, start-*, end-*, bottom-*
      if cls.start_with?("position-")
        return { category: :position, property: "position", value: cls.delete_prefix("position-") }
      end
      if cls.match?(/\A(top|bottom|start|end)-\d+\z/)
        return { category: :position, property: cls.split("-").first, value: cls.split("-").last }
      end

      # Visibility
      if cls == "visible" || cls == "invisible"
        return { category: :visibility, property: "visibility", value: cls }
      end
      if cls == "overflow-auto" || cls == "overflow-hidden" || cls == "overflow-scroll"
        return { category: :overflow, property: "overflow", value: cls.delete_prefix("overflow-") }
      end

      # Shadow
      if cls.start_with?("shadow")
        return { category: :shadow, property: "box-shadow", value: cls }
      end

      nil
    end

    # ── Tailwind Pattern Matching ──────────────────────────────────

    def self.match_tailwind_pattern(cls)
      # Spacing
      if (m = cls.match(/\A([mp])([trblxy]?)-(\d+(?:\.\d+)?|px|auto)\z/))
        prop_prefix = m[1] == "m" ? "margin" : "padding"
        side = { "t" => "-top", "r" => "-right", "b" => "-bottom", "l" => "-left",
                 "x" => "-inline", "y" => "-block", "" => "" }[m[2]]
        return { category: :spacing, property: "#{prop_prefix}#{side}", value: "#{m[3]}" }
      end

      # Width/Height
      if cls.match?(/\A[wh]-\d+/)
        prop = cls[0] == "w" ? "width" : "height"
        return { category: :sizing, property: prop, value: cls.split("-", 2).last }
      end

      # Text sizes
      if cls.match?(/\Atext-(xs|sm|base|lg|xl|2xl|3xl|4xl|5xl|6xl|7xl|8xl|9xl)\z/)
        return { category: :typography, property: "font-size", value: cls.delete_prefix("text-") }
      end

      # Flex
      if cls.start_with?("flex-", "items-", "justify-", "self-", "basis-")
        return { category: :flex, property: cls.split("-").first, value: cls.split("-")[1..].join("-") }
      end

      # Rounded
      if cls.start_with?("rounded")
        return { category: :border, property: "border-radius", value: cls }
      end

      # Bg colors
      if cls.match?(/\Abg-/)
        return { category: :color, property: "background", value: cls }
      end
      if cls.match?(/\Atext-/)
        return { category: :color, property: "color", value: cls }
      end

      nil
    end

    # ── Static Map (common BS5 classes that don't follow patterns) ─

    BOOTSTRAP_MAP = {
      # Container
      "container"       => { category: :sizing, property: "max-width", value: "responsive" },
      "container-fluid" => { category: :sizing, property: "max-width", value: "100%" },

      # Flex helpers
      "flex-row"        => { category: :flex, property: "flex-direction", value: "row" },
      "flex-column"     => { category: :flex, property: "flex-direction", value: "column" },
      "flex-wrap"       => { category: :flex, property: "flex-wrap", value: "wrap" },
      "flex-nowrap"     => { category: :flex, property: "flex-wrap", value: "nowrap" },
      "flex-grow-0"     => { category: :flex, property: "flex-grow", value: "0" },
      "flex-grow-1"     => { category: :flex, property: "flex-grow", value: "1" },
      "flex-shrink-0"   => { category: :flex, property: "flex-shrink", value: "0" },
      "flex-shrink-1"   => { category: :flex, property: "flex-shrink", value: "1" },
      "flex-fill"       => { category: :flex, property: "flex", value: "1 1 auto" },

      # Grid
      "row"             => { category: :grid, property: "display", value: "flex-row" },
      "col"             => { category: :grid, property: "flex", value: "1 0 0%" },
      "col-auto"        => { category: :grid, property: "flex", value: "0 0 auto" },

      # Misc
      "img-fluid"       => { category: :sizing, property: "max-width", value: "100%" },
      "sticky-top"      => { category: :position, property: "position", value: "sticky" },
      "fixed-top"       => { category: :position, property: "position", value: "fixed-top" },
      "fixed-bottom"    => { category: :position, property: "position", value: "fixed-bottom" },
      "min-vh-100"      => { category: :sizing, property: "min-height", value: "100vh" },
      "min-vw-100"      => { category: :sizing, property: "min-width", value: "100vw" },
      "text-decoration-none" => { category: :typography, property: "text-decoration", value: "none" },
    }.freeze
  end
end
