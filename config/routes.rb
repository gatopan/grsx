# frozen_string_literal: true

Grsx::Rails::Engine.routes.draw do
  scope :wysiwyg, controller: "grsx/wysiwyg", defaults: { format: :json } do
    get    "inspect",          action: :inspect
    patch  "update",           action: :update
    get    "styles",           action: :styles
    patch  "update_styles",    action: :update_styles
    get    "component_schema", action: :component_schema
    get    "components",       action: :list_components
    post   "duplicate",        action: :duplicate
    delete "delete",           action: :delete
    post   "insert",           action: :insert
    post   "extract_component", action: :extract_component
    post   "undo",             action: :undo
    post   "redo",             action: :redo
    get    "history",          action: :history_status
  end
end
