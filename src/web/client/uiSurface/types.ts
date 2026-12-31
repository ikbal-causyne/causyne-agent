export type UiCatalogId = 'causyne:studio/v1';

export type BindableValue<T> = T | { readonly $path: string };

export interface UiAccessibilityMeta {
  readonly label?: string | undefined;
  readonly description?: string | undefined;
  readonly live?: 'polite' | 'assertive' | 'off' | undefined;
  readonly hidden?: boolean | undefined;
}

export type UiIconName = 'preview' | 'code' | 'browser' | 'copy' | 'external' | 'refresh' | 'check';

export type UiActionName =
  | 'open_code'
  | 'open_preview'
  | 'open_file_menu'
  | 'open_browser_url'
  | 'copy_text'
  | 'open_external'
  | 'agent_action';

export interface UiActionSpec {
  readonly name: UiActionName;
  readonly args?: Record<string, BindableValue<string | number | boolean>> | undefined;
}

export interface UiTemplateChildren {
  readonly componentId: string;
  readonly path: string;
}

export type UiChildList = readonly string[] | UiTemplateChildren;

interface UiNodeBase {
  readonly id: string;
  readonly a11y?: UiAccessibilityMeta | undefined;
  readonly visible?: BindableValue<boolean> | undefined;
}

export interface UiCardNode extends UiNodeBase {
  readonly component: 'Card';
  readonly variant?: 'default' | 'subtle' | 'accent' | 'launch' | undefined;
  readonly compact?: boolean | undefined;
  readonly children: UiChildList;
}

export interface UiRowNode extends UiNodeBase {
  readonly component: 'Row';
  readonly gap?: 'xs' | 'sm' | 'md' | undefined;
  readonly align?: 'start' | 'center' | 'end' | 'stretch' | undefined;
  readonly justify?: 'start' | 'between' | 'end' | undefined;
  readonly wrap?: boolean | undefined;
  readonly children: UiChildList;
}

export interface UiColumnNode extends UiNodeBase {
  readonly component: 'Column';
  readonly gap?: 'xs' | 'sm' | 'md' | undefined;
  readonly grow?: boolean | undefined;
  readonly children: UiChildList;
}

export interface UiTextNode extends UiNodeBase {
  readonly component: 'Text';
  readonly text: BindableValue<string>;
  readonly tone?: 'primary' | 'secondary' | 'muted' | 'mono' | 'ok' | 'warn' | 'err' | undefined;
  readonly weight?: 'normal' | 'medium' | 'semibold' | undefined;
  readonly size?: 'xs' | 'sm' | 'md' | undefined;
  readonly truncate?: boolean | undefined;
  readonly tooltip?: BindableValue<string> | undefined;
}

export interface UiBadgeNode extends UiNodeBase {
  readonly component: 'Badge';
  readonly label: BindableValue<string>;
  readonly tone?: 'neutral' | 'lime' | 'ok' | 'warn' | 'err' | 'code' | undefined;
  readonly dot?: boolean | undefined;
  readonly pulse?: boolean | undefined;
  readonly filePath?: BindableValue<string> | undefined;
}

export interface UiButtonNode extends UiNodeBase {
  readonly component: 'Button';
  readonly label: BindableValue<string>;
  readonly variant?: 'primary' | 'secondary' | 'ghost' | undefined;
  readonly size?: 'sm' | 'md' | undefined;
  readonly icon?: UiIconName | undefined;
  readonly disabled?: BindableValue<boolean> | undefined;
  readonly tooltip?: BindableValue<string> | undefined;
  readonly action: UiActionSpec;
}

export interface UiDividerNode extends UiNodeBase {
  readonly component: 'Divider';
}

export interface UiCodeSnippetNode extends UiNodeBase {
  readonly component: 'CodeSnippet';
  readonly code: BindableValue<string>;
  readonly maxLines?: number | undefined;
}

export interface UiMetricItemNode extends UiNodeBase {
  readonly component: 'MetricItem';
  readonly label: BindableValue<string>;
  readonly value: BindableValue<string>;
  readonly tone?: 'neutral' | 'ok' | 'warn' | 'err' | undefined;
}

export interface UiCollapsibleNode extends UiNodeBase {
  readonly component: 'Collapsible';
  readonly label: BindableValue<string>;
  readonly openByDefault?: boolean | undefined;
  readonly children: UiChildList;
}

export interface UiCalloutNode extends UiNodeBase {
  readonly component: 'Callout';
  readonly tone?: 'info' | 'ok' | 'warn' | 'err' | undefined;
  readonly title?: BindableValue<string> | undefined;
  readonly body: BindableValue<string>;
}

export interface UiProgressBarNode extends UiNodeBase {
  readonly component: 'ProgressBar';
  readonly value: BindableValue<number>;
  readonly max?: BindableValue<number> | undefined;
  readonly label?: BindableValue<string> | undefined;
  readonly tone?: 'lime' | 'ok' | 'warn' | 'err' | undefined;
}

export interface UiTagListNode extends UiNodeBase {
  readonly component: 'TagList';
  readonly items: BindableValue<readonly string[]>;
  readonly tone?: 'neutral' | 'lime' | 'ok' | 'warn' | 'err' | undefined;
}

export interface UiChoiceItemSpec {
  readonly id: string;
  readonly label: string;
  readonly description?: string | undefined;
  readonly recommended?: boolean | undefined;
  readonly badge?: string | undefined;
}

export interface UiChoiceGroupNode extends UiNodeBase {
  readonly component: 'ChoiceGroup';
  readonly variant?: 'cards' | 'pills' | undefined;
  readonly multiSelect?: boolean | undefined;
  readonly items: BindableValue<readonly UiChoiceItemSpec[]>;
  readonly selectedIds?: BindableValue<readonly string[]> | undefined;
  readonly disabled?: BindableValue<boolean> | undefined;
  readonly action: UiActionSpec;
}

export type UiComponentNode =
  | UiCardNode
  | UiRowNode
  | UiColumnNode
  | UiTextNode
  | UiBadgeNode
  | UiButtonNode
  | UiDividerNode
  | UiCodeSnippetNode
  | UiMetricItemNode
  | UiCollapsibleNode
  | UiCalloutNode
  | UiProgressBarNode
  | UiTagListNode
  | UiChoiceGroupNode;

export interface UiSurfaceSpec {
  readonly surfaceId: string;
  readonly rootId?: string | undefined;
  readonly catalogId?: UiCatalogId | undefined;
  readonly components: readonly UiComponentNode[];
  readonly dataModel?: Record<string, unknown> | undefined;
}

export interface UiActionDispatchContext {
  readonly surfaceId: string;
  readonly action: UiActionName;
  readonly args: Record<string, string | number | boolean>;
  readonly triggerEl: HTMLButtonElement;
}

export type UiActionHandler = (ctx: UiActionDispatchContext) => void | Promise<void>;
