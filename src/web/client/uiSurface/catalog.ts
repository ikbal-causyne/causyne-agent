import type { UiComponentNode, UiSurfaceSpec } from './types.js';

export interface ArtifactDeckItem {
  readonly path: string;
  readonly filename: string;
  readonly directory: string;
  readonly badge: string;
  readonly kindLabel: string;
  readonly statusLabel: string;
  readonly statusTone: 'neutral' | 'lime' | 'ok' | 'warn' | 'err';
  readonly metaSummary: string;
  readonly canPreview: boolean;
  readonly canOpenCode: boolean;
  readonly isWorking: boolean;
  readonly snippetTail: string;
}

export interface ServerLaunchItem {
  readonly url: string;
  readonly hostLabel: string;
  readonly pathLabel: string;
}

export interface VerificationCheckItem {
  readonly label: string;
  readonly detail: string;
  readonly tone: 'ok' | 'warn' | 'err' | 'neutral';
}

export function buildArtifactDeckSurface(
  surfaceId: string,
  items: readonly ArtifactDeckItem[]
): UiSurfaceSpec {
  const components: UiComponentNode[] = [
    {
      id: 'root',
      component: 'Column',
      gap: 'sm',
      children: { componentId: 'artifact-card', path: '/items' }
    },
    {
      id: 'artifact-card',
      component: 'Card',
      variant: 'default',
      children: ['card-top', 'card-snippet']
    },
    {
      id: 'card-top',
      component: 'Row',
      gap: 'sm',
      align: 'center',
      justify: 'between',
      wrap: true,
      children: ['card-left', 'card-actions']
    },
    {
      id: 'card-left',
      component: 'Row',
      gap: 'sm',
      align: 'center',
      children: ['file-badge', 'file-info']
    },
    {
      id: 'file-badge',
      component: 'Badge',
      label: { $path: 'badge' },
      filePath: { $path: 'path' },
      tone: 'code'
    },
    {
      id: 'file-info',
      component: 'Column',
      gap: 'xs',
      grow: true,
      children: ['file-title-row', 'file-meta-row']
    },
    {
      id: 'file-title-row',
      component: 'Row',
      gap: 'xs',
      align: 'center',
      children: ['file-name', 'file-dir']
    },
    {
      id: 'file-name',
      component: 'Text',
      text: { $path: 'filename' },
      tone: 'primary',
      weight: 'semibold',
      size: 'sm',
      truncate: true,
      tooltip: { $path: 'path' }
    },
    {
      id: 'file-dir',
      component: 'Text',
      text: { $path: 'directory' },
      tone: 'mono',
      size: 'xs',
      truncate: true,
      tooltip: { $path: 'path' },
      visible: { $path: 'hasDirectory' }
    },
    {
      id: 'file-meta-row',
      component: 'Row',
      gap: 'xs',
      align: 'center',
      wrap: true,
      children: ['status-pill', 'meta-text']
    },
    {
      id: 'status-pill',
      component: 'Badge',
      label: { $path: 'statusLabel' },
      tone: 'ok',
      dot: true,
      pulse: false,
      visible: { $path: 'isReady' }
    },
    {
      id: 'meta-text',
      component: 'Text',
      text: { $path: 'metaSummary' },
      tone: 'muted',
      size: 'xs',
      truncate: true
    },
    {
      id: 'card-actions',
      component: 'Row',
      gap: 'xs',
      align: 'center',
      children: ['btn-code', 'btn-preview']
    },
    {
      id: 'btn-code',
      component: 'Button',
      label: 'View Code',
      variant: 'secondary',
      size: 'sm',
      icon: 'code',
      visible: { $path: 'canOpenCode' },
      tooltip: 'Open workspace file in Code editor',
      action: {
        name: 'open_code',
        args: { path: { $path: 'path' } }
      }
    },
    {
      id: 'btn-preview',
      component: 'Button',
      label: 'Live Preview',
      variant: 'primary',
      size: 'sm',
      icon: 'preview',
      visible: { $path: 'canPreview' },
      tooltip: 'Open isolated live preview in Studio',
      action: {
        name: 'open_preview',
        args: { path: { $path: 'path' } }
      }
    },
    {
      id: 'card-snippet',
      component: 'CodeSnippet',
      code: { $path: 'snippetTail' },
      maxLines: 6,
      visible: { $path: 'showSnippet' }
    }
  ];

  const dataItems = items.map((item) => ({
    ...item,
    hasDirectory: Boolean(item.directory),
    isReady: !item.isWorking && item.statusTone === 'ok',
    showSnippet: item.isWorking && Boolean(item.snippetTail.trim())
  }));

  return {
    surfaceId,
    rootId: 'root',
    catalogId: 'causyne:studio/v1',
    components,
    dataModel: { items: dataItems }
  };
}

export function buildServerLaunchSurface(
  surfaceId: string,
  servers: readonly ServerLaunchItem[]
): UiSurfaceSpec {
  const components: UiComponentNode[] = [
    {
      id: 'root',
      component: 'Column',
      gap: 'xs',
      children: { componentId: 'launch-card', path: '/servers' }
    },
    {
      id: 'launch-card',
      component: 'Card',
      variant: 'launch',
      compact: true,
      children: ['launch-row']
    },
    {
      id: 'launch-row',
      component: 'Row',
      gap: 'sm',
      align: 'center',
      justify: 'between',
      wrap: true,
      children: ['launch-left', 'launch-actions']
    },
    {
      id: 'launch-left',
      component: 'Row',
      gap: 'sm',
      align: 'center',
      children: ['live-badge', 'launch-info']
    },
    {
      id: 'live-badge',
      component: 'Badge',
      label: 'Local Server',
      tone: 'lime',
      dot: true,
      pulse: true
    },
    {
      id: 'launch-info',
      component: 'Row',
      gap: 'xs',
      align: 'center',
      children: ['launch-host', 'launch-path']
    },
    {
      id: 'launch-host',
      component: 'Text',
      text: { $path: 'hostLabel' },
      tone: 'mono',
      weight: 'medium',
      size: 'sm',
      tooltip: { $path: 'url' }
    },
    {
      id: 'launch-path',
      component: 'Text',
      text: { $path: 'pathLabel' },
      tone: 'muted',
      size: 'xs',
      truncate: true,
      visible: { $path: 'hasPath' }
    },
    {
      id: 'launch-actions',
      component: 'Row',
      gap: 'xs',
      align: 'center',
      children: ['btn-copy-url', 'btn-open-live']
    },
    {
      id: 'btn-copy-url',
      component: 'Button',
      label: 'Copy',
      variant: 'ghost',
      size: 'sm',
      icon: 'copy',
      tooltip: 'Copy server URL',
      action: {
        name: 'copy_text',
        args: { text: { $path: 'url' } }
      }
    },
    {
      id: 'btn-open-live',
      component: 'Button',
      label: 'Open Live Browser',
      variant: 'primary',
      size: 'sm',
      icon: 'browser',
      action: {
        name: 'open_browser_url',
        args: { url: { $path: 'url' } }
      }
    }
  ];

  return {
    surfaceId,
    rootId: 'root',
    catalogId: 'causyne:studio/v1',
    components,
    dataModel: {
      servers: servers.map((s) => ({
        ...s,
        hasPath: Boolean(s.pathLabel && s.pathLabel !== '/')
      }))
    }
  };
}

export function buildVerificationStripSurface(
  surfaceId: string,
  checks: readonly VerificationCheckItem[]
): UiSurfaceSpec {
  const components: UiComponentNode[] = [
    {
      id: 'root',
      component: 'Card',
      variant: 'subtle',
      compact: true,
      children: ['verify-row']
    },
    {
      id: 'verify-row',
      component: 'Row',
      gap: 'sm',
      align: 'center',
      wrap: true,
      children: { componentId: 'verify-item', path: '/checks' }
    },
    {
      id: 'verify-item',
      component: 'MetricItem',
      label: { $path: 'label' },
      value: { $path: 'detail' },
      tone: 'ok'
    }
  ];

  return {
    surfaceId,
    rootId: 'root',
    catalogId: 'causyne:studio/v1',
    components,
    dataModel: { checks }
  };
}
