export function buildArtifactDeckSurface(surfaceId, items) {
    const hasWorkingItem = items.some((item) => item.isWorking);
    const useCollapsibleGroup = !hasWorkingItem && items.length >= 2;
    const createdOnly = items.length > 0 && items.every((item) => item.metaSummary.startsWith('Created'));
    const deckSummary = `${items.length} ${items.length === 1 ? 'file' : 'files'} ${createdOnly ? 'created' : 'changed'}`;
    const components = [
        useCollapsibleGroup
            ? {
                id: 'root',
                component: 'Card',
                variant: 'subtle',
                compact: true,
                children: ['deck-collapsible']
            }
            : {
                id: 'root',
                component: 'Column',
                gap: 'xs',
                children: { componentId: 'artifact-card', path: '/items' }
            },
        ...(useCollapsibleGroup
            ? [
                {
                    id: 'deck-collapsible',
                    component: 'Collapsible',
                    label: { $path: 'deckSummary' },
                    openByDefault: items.length <= 2,
                    children: ['deck-list']
                },
                {
                    id: 'deck-list',
                    component: 'Column',
                    gap: 'xs',
                    children: { componentId: 'artifact-card', path: '/items' }
                }
            ]
            : []),
        {
            id: 'artifact-card',
            component: 'Card',
            variant: 'default',
            compact: true,
            children: ['card-top', 'card-snippet']
        },
        {
            id: 'card-top',
            component: 'Row',
            gap: 'sm',
            align: 'center',
            justify: 'between',
            wrap: false,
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
            component: 'Row',
            gap: 'xs',
            align: 'center',
            children: ['file-name', 'meta-text']
        },
        {
            id: 'file-name',
            component: 'Text',
            text: { $path: 'filename' },
            tone: 'primary',
            weight: 'medium',
            size: 'sm',
            truncate: true,
            tooltip: { $path: 'path' }
        },
        {
            id: 'meta-text',
            component: 'Text',
            text: { $path: 'compactMeta' },
            tone: 'muted',
            size: 'xs',
            truncate: true,
            tooltip: { $path: 'path' }
        },
        {
            id: 'card-actions',
            component: 'Row',
            gap: 'xs',
            align: 'center',
            children: ['btn-code', 'btn-preview', 'btn-file-menu']
        },
        {
            id: 'btn-code',
            component: 'Button',
            label: 'Code',
            variant: 'ghost',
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
            label: { $path: 'previewLabel' },
            variant: 'primary',
            size: 'sm',
            icon: 'preview',
            visible: { $path: 'canPreview' },
            tooltip: 'Open preview or media player in Studio',
            action: {
                name: 'open_preview',
                args: { path: { $path: 'path' } }
            }
        },
        {
            id: 'btn-file-menu',
            component: 'Button',
            label: '⋯',
            variant: 'ghost',
            size: 'sm',
            tooltip: 'More file & OS actions',
            action: {
                name: 'open_file_menu',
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
    const dataItems = items.map((item) => {
        const compactMeta = item.metaSummary
            .replace(/\s*·\s*Source File\b/i, '')
            .trim();
        const isMediaFile = /\.(?:mp3|wav|flac|ogg|oga|opus|m4a|m4b|aac|weba|aiff|aif|caf|wma|mid|midi|mp4|m4v|webm|mov|ogv|mkv|avi|mpg|mpeg|3gp|flv|wmv)$/i.test(item.path);
        return {
            ...item,
            compactMeta,
            previewLabel: isMediaFile ? 'Play' : 'Preview',
            hasDirectory: Boolean(item.directory),
            isReady: !item.isWorking && item.statusTone === 'ok',
            showSnippet: item.isWorking && Boolean(item.snippetTail.trim())
        };
    });
    return {
        surfaceId,
        rootId: 'root',
        catalogId: 'causyne:studio/v1',
        components,
        dataModel: { deckSummary, items: dataItems }
    };
}
export function buildServerLaunchSurface(surfaceId, servers) {
    const components = [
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
export function buildVerificationStripSurface(surfaceId, checks) {
    const components = [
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
