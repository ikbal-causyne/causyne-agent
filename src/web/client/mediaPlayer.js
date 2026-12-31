import { announceStatus } from './dom.js';
import { createFileIconSvg, languageLabelForPath } from './fileIcons.js';
import { formatMediaBytes, formatMediaClock, formatMediaMetadataChips, formatRemainingClock, openDefaultActionLabel, revealActionLabel } from './osShortcuts.js';
import { apiUrl, authHeaders, buildWorkspacePreviewUrl, state } from './state.js';
export { formatMediaBytes, formatMediaClock, formatMediaMetadataChips, formatRemainingClock };
export const PLAYBACK_RATES = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const MAX_WAVEFORM_DECODE_BYTES = 24 * 1024 * 1024;
const SVG_NS = 'http://www.w3.org/2000/svg';
function makeSvgIcon(paths, viewBox = '0 0 24 24', fill = false) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('aria-hidden', 'true');
    if (fill) {
        svg.setAttribute('fill', 'currentColor');
        svg.setAttribute('stroke', 'none');
    }
    else {
        svg.setAttribute('fill', 'none');
        svg.setAttribute('stroke', 'currentColor');
        svg.setAttribute('stroke-width', '2');
        svg.setAttribute('stroke-linecap', 'round');
        svg.setAttribute('stroke-linejoin', 'round');
    }
    for (const d of paths) {
        const p = document.createElementNS(SVG_NS, 'path');
        p.setAttribute('d', d);
        svg.appendChild(p);
    }
    return svg;
}
const ICON_PLAY = ['M7 5.5v13l11-6.5-11-6.5z'];
const ICON_PAUSE = ['M7 5h3.5v14H7z', 'M13.5 5H17v14h-3.5z'];
const ICON_VOL = ['M11 5L6 9H2v6h4l5 4V5z', 'M15.54 8.46a5 5 0 0 1 0 7.07', 'M19.07 4.93a10 10 0 0 1 0 14.14'];
const ICON_MUTE = ['M11 5L6 9H2v6h4l5 4V5z', 'M22 9l-6 6', 'M16 9l6 6'];
const ICON_BACK_10 = ['M11 17a5 5 0 1 0-4.9-6', 'M6 5v5h5'];
const ICON_FWD_10 = ['M13 17a5 5 0 1 1 4.9-6', 'M18 5v5h-5'];
const ICON_LOOP = ['M17 2l4 4-4 4', 'M3 11v-1a4 4 0 0 1 4-4h14', 'M7 22l-4-4 4-4', 'M21 13v1a4 4 0 0 1-4 4H3'];
const ICON_PIP = ['M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5z', 'M12 12h7v5h-7z'];
const ICON_FULLSCREEN = ['M8 3H5a2 2 0 0 0-2 2v3', 'M21 8V5a2 2 0 0 0-2-2h-3', 'M3 16v3a2 2 0 0 0 2 2h3', 'M16 21h3a2 2 0 0 0 2-2v-3'];
const ICON_MORE = ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'];
let activeCleanup = null;
let activeMediaKey = null;
export function teardownMediaPlayer() {
    if (activeCleanup) {
        try {
            activeCleanup();
        }
        catch { /* ignore */ }
        activeCleanup = null;
    }
    activeMediaKey = null;
}
function buildMediaStreamUrl(relPath, version) {
    const base = buildWorkspacePreviewUrl(relPath, false, false);
    if (!base)
        return null;
    if (!version)
        return base;
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}v=${encodeURIComponent(version)}`;
}
function renderMetadataChipsInto(el, meta, relPath, size) {
    el.textContent = '';
    for (const label of formatMediaMetadataChips(meta, relPath, size)) {
        const chip = document.createElement('span');
        chip.className = 'media-meta-chip';
        chip.textContent = label;
        el.appendChild(chip);
    }
}
function buildActionButtonsRow(opts) {
    const row = document.createElement('div');
    row.className = 'media-actions-row';
    const caps = state.desktopCapabilities;
    const canNative = caps ? caps.canOpenNative : true;
    if (canNative) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-ghost media-action-btn';
        openBtn.textContent = openDefaultActionLabel(opts.kind);
        openBtn.addEventListener('click', () => opts.onOpenDefault(opts.relPath));
        row.appendChild(openBtn);
        const revBtn = document.createElement('button');
        revBtn.type = 'button';
        revBtn.className = 'btn-ghost media-action-btn';
        revBtn.textContent = revealActionLabel(caps, state.hostPlatform);
        revBtn.addEventListener('click', () => opts.onReveal(opts.relPath));
        row.appendChild(revBtn);
    }
    const dlBtn = document.createElement('button');
    dlBtn.type = 'button';
    dlBtn.className = 'btn-ghost media-action-btn';
    dlBtn.textContent = 'Download';
    dlBtn.addEventListener('click', () => opts.onDownload(opts.relPath));
    row.appendChild(dlBtn);
    const moreBtn = document.createElement('button');
    moreBtn.type = 'button';
    moreBtn.className = 'icon-btn media-more-btn';
    moreBtn.title = 'File actions';
    moreBtn.setAttribute('aria-label', 'File actions');
    moreBtn.appendChild(makeSvgIcon(ICON_MORE));
    moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        opts.onOpenContextMenu(opts.relPath, moreBtn);
    });
    row.appendChild(moreBtn);
    return row;
}
function buildFallbackCard(opts, reason, meta) {
    const card = document.createElement('div');
    card.className = 'media-fallback-card';
    const iconWrap = document.createElement('div');
    iconWrap.className = 'media-fallback-icon';
    iconWrap.appendChild(createFileIconSvg(opts.relPath, false, false, 'doc-binary-svg'));
    card.appendChild(iconWrap);
    const title = document.createElement('div');
    title.className = 'doc-state-title';
    title.textContent = opts.relPath.split('/').pop() || opts.relPath;
    card.appendChild(title);
    const sub = document.createElement('div');
    sub.className = 'doc-state-sub';
    sub.textContent = reason;
    card.appendChild(sub);
    const chips = document.createElement('div');
    chips.className = 'media-meta-chips';
    renderMetadataChipsInto(chips, meta, opts.relPath, opts.size);
    card.appendChild(chips);
    const actions = buildActionButtonsRow(opts);
    actions.classList.add('media-fallback-actions');
    card.appendChild(actions);
    return card;
}
function drawWaveformBars(canvas, peaks, progress) {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const w = Math.max(160, Math.floor(rect.width || 420));
    const h = Math.max(48, Math.floor(rect.height || 72));
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx)
        return;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);
    const styles = window.getComputedStyle(document.documentElement);
    const playedColor = styles.getPropertyValue('--lime').trim() || '#9fe043';
    const unplayedColor = styles.getPropertyValue('--border-strong').trim() || 'rgba(255,255,255,0.22)';
    const count = peaks.length;
    const gap = 2;
    const barW = Math.max(2, (w - gap * (count - 1)) / count);
    const midY = h / 2;
    const clampedProgress = Math.max(0, Math.min(1, progress));
    for (let i = 0; i < count; i += 1) {
        const amp = Math.max(0.08, Math.min(1, peaks[i] ?? 0.15));
        const barH = Math.max(4, amp * (h - 10));
        const x = i * (barW + gap);
        const ratio = count > 1 ? i / (count - 1) : 0;
        ctx.fillStyle = ratio <= clampedProgress ? playedColor : unplayedColor;
        const y = midY - barH / 2;
        const radius = Math.min(2, barW / 2);
        ctx.beginPath();
        if (typeof ctx.roundRect === 'function') {
            ctx.roundRect(x, y, barW, barH, radius);
        }
        else {
            ctx.rect(x, y, barW, barH);
        }
        ctx.fill();
    }
    ctx.restore();
}
function generatePlaceholderPeaks(seedText, barCount = 72) {
    let hash = 2166136261;
    for (let i = 0; i < seedText.length; i += 1) {
        hash ^= seedText.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    const out = [];
    for (let i = 0; i < barCount; i += 1) {
        hash ^= hash << 13;
        hash ^= hash >>> 17;
        hash ^= hash << 5;
        const env = Math.sin((i / (barCount - 1)) * Math.PI);
        const raw = (Math.abs(hash) % 100) / 100;
        out.push(0.14 + (0.28 + raw * 0.62) * (0.35 + env * 0.65));
    }
    return out;
}
export function mountMediaPlayer(opts) {
    const mountKey = `${opts.kind}|${opts.relPath}|${opts.version}|${opts.size}`;
    if (activeMediaKey === mountKey && opts.container.childElementCount > 0) {
        return;
    }
    teardownMediaPlayer();
    activeMediaKey = mountKey;
    const container = opts.container;
    container.textContent = '';
    const streamUrl = buildMediaStreamUrl(opts.relPath, opts.version);
    const abortCtrl = new AbortController();
    let latestMeta = { kind: opts.kind, mimeType: opts.mimeType, size: opts.size };
    let overlayTimer = null;
    let audioCtx = null;
    const clearOverlayTimer = () => {
        if (overlayTimer !== null) {
            window.clearTimeout(overlayTimer);
            overlayTimer = null;
        }
    };
    if (!streamUrl) {
        container.appendChild(buildFallbackCard(opts, 'Local preview stream server is not ready yet.', latestMeta));
        activeCleanup = () => {
            abortCtrl.abort();
            container.textContent = '';
        };
        return;
    }
    const root = document.createElement('div');
    root.className = `media-player-root media-kind-${opts.kind}`;
    root.tabIndex = 0;
    root.setAttribute('aria-label', `${opts.kind === 'audio' ? 'Audio' : 'Video'} player for ${opts.relPath}`);
    const mediaEl = opts.kind === 'video'
        ? document.createElement('video')
        : document.createElement('audio');
    mediaEl.preload = 'metadata';
    mediaEl.src = streamUrl;
    if (mediaEl instanceof HTMLVideoElement) {
        mediaEl.playsInline = true;
        mediaEl.className = 'media-video-el';
    }
    let scrubbing = false;
    let rateIdx = PLAYBACK_RATES.indexOf(1);
    if (rateIdx < 0)
        rateIdx = 2;
    let peaks = generatePlaceholderPeaks(opts.relPath);
    let waveCanvas = null;
    let metaChipsEl = null;
    let noAudioBadge = null;
    // Shared control elements
    const playBtn = document.createElement('button');
    playBtn.type = 'button';
    playBtn.className = 'media-ctrl-btn media-play-btn';
    playBtn.title = 'Play / Pause (Space)';
    playBtn.setAttribute('aria-label', 'Play');
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'media-ctrl-btn';
    backBtn.title = 'Back 10 seconds (J)';
    backBtn.setAttribute('aria-label', 'Skip back 10 seconds');
    backBtn.appendChild(makeSvgIcon(ICON_BACK_10));
    const fwdBtn = document.createElement('button');
    fwdBtn.type = 'button';
    fwdBtn.className = 'media-ctrl-btn';
    fwdBtn.title = 'Forward 10 seconds (L)';
    fwdBtn.setAttribute('aria-label', 'Skip forward 10 seconds');
    fwdBtn.appendChild(makeSvgIcon(ICON_FWD_10));
    const timeElapsed = document.createElement('span');
    timeElapsed.className = 'media-clock';
    timeElapsed.textContent = '0:00';
    const timeRemain = document.createElement('span');
    timeRemain.className = 'media-clock media-clock-dim';
    timeRemain.textContent = '0:00';
    const scrub = document.createElement('input');
    scrub.type = 'range';
    scrub.className = 'media-scrub';
    scrub.min = '0';
    scrub.max = '1000';
    scrub.step = '1';
    scrub.value = '0';
    scrub.setAttribute('aria-label', 'Seek timeline');
    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'media-ctrl-btn';
    muteBtn.title = 'Mute / Unmute (M)';
    muteBtn.setAttribute('aria-label', 'Mute');
    const volSlider = document.createElement('input');
    volSlider.type = 'range';
    volSlider.className = 'media-vol-slider';
    volSlider.min = '0';
    volSlider.max = '1';
    volSlider.step = '0.02';
    volSlider.value = '1';
    volSlider.setAttribute('aria-label', 'Volume');
    const speedBtn = document.createElement('button');
    speedBtn.type = 'button';
    speedBtn.className = 'media-pill-btn';
    speedBtn.title = 'Playback speed';
    speedBtn.textContent = '1×';
    const loopBtn = document.createElement('button');
    loopBtn.type = 'button';
    loopBtn.className = 'media-ctrl-btn';
    loopBtn.title = 'Toggle loop (R)';
    loopBtn.setAttribute('aria-label', 'Toggle loop');
    loopBtn.setAttribute('aria-pressed', 'false');
    loopBtn.appendChild(makeSvgIcon(ICON_LOOP));
    const syncPlayIcon = () => {
        playBtn.textContent = '';
        if (mediaEl.paused) {
            playBtn.appendChild(makeSvgIcon(ICON_PLAY, '0 0 24 24', true));
            playBtn.setAttribute('aria-label', 'Play');
        }
        else {
            playBtn.appendChild(makeSvgIcon(ICON_PAUSE, '0 0 24 24', true));
            playBtn.setAttribute('aria-label', 'Pause');
        }
    };
    const syncVolumeIcon = () => {
        muteBtn.textContent = '';
        const muted = mediaEl.muted || mediaEl.volume === 0;
        muteBtn.appendChild(makeSvgIcon(muted ? ICON_MUTE : ICON_VOL));
        muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
        volSlider.value = muted ? '0' : String(mediaEl.volume);
    };
    const syncTimeline = () => {
        const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0
            ? mediaEl.duration
            : (latestMeta.durationSec || 0);
        const cur = Number.isFinite(mediaEl.currentTime) ? mediaEl.currentTime : 0;
        if (!scrubbing) {
            const ratio = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
            scrub.value = String(Math.round(ratio * 1000));
            scrub.style.setProperty('--media-progress', `${(ratio * 100).toFixed(2)}%`);
            timeElapsed.textContent = formatMediaClock(cur);
            timeRemain.textContent = opts.kind === 'audio'
                ? formatRemainingClock(cur, dur)
                : formatMediaClock(dur);
            if (waveCanvas)
                drawWaveformBars(waveCanvas, peaks, ratio);
        }
    };
    const togglePlay = () => {
        if (mediaEl.paused) {
            void mediaEl.play().catch((err) => {
                const msg = err instanceof Error ? err.message : 'Playback blocked.';
                announceStatus(msg);
            });
        }
        else {
            mediaEl.pause();
        }
    };
    const seekBy = (deltaSec) => {
        const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
        const next = Math.max(0, dur > 0 ? Math.min(dur, mediaEl.currentTime + deltaSec) : mediaEl.currentTime + deltaSec);
        mediaEl.currentTime = next;
        syncTimeline();
    };
    playBtn.addEventListener('click', togglePlay);
    backBtn.addEventListener('click', () => seekBy(-10));
    fwdBtn.addEventListener('click', () => seekBy(10));
    scrub.addEventListener('pointerdown', () => { scrubbing = true; });
    scrub.addEventListener('input', () => {
        scrubbing = true;
        const ratio = Number(scrub.value) / 1000;
        const dur = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0
            ? mediaEl.duration
            : (latestMeta.durationSec || 0);
        scrub.style.setProperty('--media-progress', `${(ratio * 100).toFixed(2)}%`);
        if (dur > 0) {
            const previewSec = ratio * dur;
            timeElapsed.textContent = formatMediaClock(previewSec);
            timeRemain.textContent = opts.kind === 'audio'
                ? formatRemainingClock(previewSec, dur)
                : formatMediaClock(dur);
        }
        if (waveCanvas)
            drawWaveformBars(waveCanvas, peaks, ratio);
    });
    const commitScrub = () => {
        if (!scrubbing)
            return;
        scrubbing = false;
        const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
        if (dur > 0) {
            mediaEl.currentTime = (Number(scrub.value) / 1000) * dur;
        }
        syncTimeline();
    };
    scrub.addEventListener('change', commitScrub);
    scrub.addEventListener('pointerup', commitScrub);
    muteBtn.addEventListener('click', () => {
        mediaEl.muted = !mediaEl.muted;
        if (!mediaEl.muted && mediaEl.volume === 0)
            mediaEl.volume = 0.8;
        syncVolumeIcon();
    });
    volSlider.addEventListener('input', () => {
        const v = Math.max(0, Math.min(1, Number(volSlider.value)));
        mediaEl.volume = v;
        mediaEl.muted = v === 0;
        syncVolumeIcon();
    });
    speedBtn.addEventListener('click', () => {
        rateIdx = (rateIdx + 1) % PLAYBACK_RATES.length;
        const rate = PLAYBACK_RATES[rateIdx] ?? 1;
        mediaEl.playbackRate = rate;
        speedBtn.textContent = `${rate}×`;
    });
    loopBtn.addEventListener('click', () => {
        mediaEl.loop = !mediaEl.loop;
        loopBtn.classList.toggle('active', mediaEl.loop);
        loopBtn.setAttribute('aria-pressed', mediaEl.loop ? 'true' : 'false');
    });
    if (opts.kind === 'audio') {
        const card = document.createElement('div');
        card.className = 'media-audio-card';
        const top = document.createElement('div');
        top.className = 'media-audio-head';
        const art = document.createElement('div');
        art.className = 'media-audio-artwork';
        art.appendChild(createFileIconSvg(opts.relPath, false, false, 'media-audio-icon'));
        top.appendChild(art);
        const titleCol = document.createElement('div');
        titleCol.className = 'media-audio-titles';
        const titleEl = document.createElement('div');
        titleEl.className = 'media-audio-title';
        titleEl.textContent = opts.relPath.split('/').pop() || opts.relPath;
        titleCol.appendChild(titleEl);
        const pathSub = document.createElement('div');
        pathSub.className = 'media-audio-path';
        pathSub.textContent = opts.relPath;
        titleCol.appendChild(pathSub);
        metaChipsEl = document.createElement('div');
        metaChipsEl.className = 'media-meta-chips';
        renderMetadataChipsInto(metaChipsEl, latestMeta, opts.relPath, opts.size);
        titleCol.appendChild(metaChipsEl);
        top.appendChild(titleCol);
        card.appendChild(top);
        const waveWrap = document.createElement('div');
        waveWrap.className = 'media-wave-wrap';
        waveCanvas = document.createElement('canvas');
        waveCanvas.className = 'media-wave-canvas';
        waveCanvas.title = 'Click to seek';
        waveCanvas.addEventListener('click', (ev) => {
            const rect = waveCanvas.getBoundingClientRect();
            const dur = Number.isFinite(mediaEl.duration) ? mediaEl.duration : 0;
            if (rect.width > 0 && dur > 0) {
                const ratio = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
                mediaEl.currentTime = ratio * dur;
                syncTimeline();
            }
        });
        waveWrap.appendChild(waveCanvas);
        card.appendChild(waveWrap);
        const timelineRow = document.createElement('div');
        timelineRow.className = 'media-timeline-row';
        timelineRow.appendChild(timeElapsed);
        timelineRow.appendChild(scrub);
        timelineRow.appendChild(timeRemain);
        card.appendChild(timelineRow);
        const ctrlRow = document.createElement('div');
        ctrlRow.className = 'media-controls-row';
        const leftCtrls = document.createElement('div');
        leftCtrls.className = 'media-ctrl-group';
        leftCtrls.appendChild(backBtn);
        leftCtrls.appendChild(playBtn);
        leftCtrls.appendChild(fwdBtn);
        ctrlRow.appendChild(leftCtrls);
        const rightCtrls = document.createElement('div');
        rightCtrls.className = 'media-ctrl-group';
        rightCtrls.appendChild(loopBtn);
        rightCtrls.appendChild(speedBtn);
        rightCtrls.appendChild(muteBtn);
        rightCtrls.appendChild(volSlider);
        ctrlRow.appendChild(rightCtrls);
        card.appendChild(ctrlRow);
        card.appendChild(buildActionButtonsRow(opts));
        card.appendChild(mediaEl);
        root.appendChild(card);
        requestAnimationFrame(() => {
            if (waveCanvas)
                drawWaveformBars(waveCanvas, peaks, 0);
        });
        // Optional waveform decoding for files <= 24 MiB via same-origin Bearer route
        if (opts.size > 0 && opts.size <= MAX_WAVEFORM_DECODE_BYTES && typeof AudioContext !== 'undefined') {
            void fetch(apiUrl(`/api/file/raw?path=${encodeURIComponent(opts.relPath)}`), {
                headers: authHeaders(),
                signal: abortCtrl.signal
            })
                .then((res) => (res.ok ? res.arrayBuffer() : null))
                .then(async (buf) => {
                if (!buf || abortCtrl.signal.aborted)
                    return;
                audioCtx = new AudioContext();
                const decoded = await audioCtx.decodeAudioData(buf.slice(0));
                if (abortCtrl.signal.aborted)
                    return;
                const chan = decoded.getChannelData(0);
                const bars = 80;
                const step = Math.max(1, Math.floor(chan.length / bars));
                const computed = [];
                let maxPeak = 0.001;
                for (let b = 0; b < bars; b += 1) {
                    const start = b * step;
                    const end = Math.min(chan.length, start + step);
                    let peak = 0;
                    const stride = Math.max(1, Math.floor((end - start) / 256));
                    for (let i = start; i < end; i += stride) {
                        const v = Math.abs(chan[i] ?? 0);
                        if (v > peak)
                            peak = v;
                    }
                    computed.push(peak);
                    if (peak > maxPeak)
                        maxPeak = peak;
                }
                peaks = computed.map((v) => Math.max(0.08, v / maxPeak));
                syncTimeline();
            })
                .catch(() => { })
                .finally(() => {
                if (audioCtx) {
                    void audioCtx.close().catch(() => { });
                    audioCtx = null;
                }
            });
        }
    }
    else {
        // Video Studio Theater Stage
        const stageWrap = document.createElement('div');
        stageWrap.className = 'media-video-stage is-controls-visible';
        const videoEl = mediaEl;
        videoEl.addEventListener('click', togglePlay);
        videoEl.addEventListener('dblclick', () => {
            if (document.fullscreenElement) {
                void document.exitFullscreen().catch(() => { });
            }
            else {
                void stageWrap.requestFullscreen?.().catch(() => { });
            }
        });
        stageWrap.appendChild(videoEl);
        const overlay = document.createElement('div');
        overlay.className = 'media-video-overlay';
        const timelineRow = document.createElement('div');
        timelineRow.className = 'media-timeline-row';
        timelineRow.appendChild(timeElapsed);
        timelineRow.appendChild(scrub);
        timelineRow.appendChild(timeRemain);
        overlay.appendChild(timelineRow);
        const ctrlRow = document.createElement('div');
        ctrlRow.className = 'media-controls-row';
        const leftCtrls = document.createElement('div');
        leftCtrls.className = 'media-ctrl-group';
        leftCtrls.appendChild(playBtn);
        leftCtrls.appendChild(backBtn);
        leftCtrls.appendChild(fwdBtn);
        noAudioBadge = document.createElement('span');
        noAudioBadge.className = 'media-no-audio-badge';
        noAudioBadge.textContent = 'No audio';
        noAudioBadge.hidden = true;
        leftCtrls.appendChild(noAudioBadge);
        ctrlRow.appendChild(leftCtrls);
        const rightCtrls = document.createElement('div');
        rightCtrls.className = 'media-ctrl-group';
        rightCtrls.appendChild(muteBtn);
        rightCtrls.appendChild(volSlider);
        rightCtrls.appendChild(speedBtn);
        rightCtrls.appendChild(loopBtn);
        if (typeof document.pictureInPictureEnabled === 'boolean' && document.pictureInPictureEnabled) {
            const pipBtn = document.createElement('button');
            pipBtn.type = 'button';
            pipBtn.className = 'media-ctrl-btn';
            pipBtn.title = 'Picture-in-Picture (P)';
            pipBtn.setAttribute('aria-label', 'Toggle Picture-in-Picture');
            pipBtn.appendChild(makeSvgIcon(ICON_PIP));
            pipBtn.addEventListener('click', () => {
                if (document.pictureInPictureElement === videoEl) {
                    void document.exitPictureInPicture().catch(() => { });
                }
                else {
                    void videoEl.requestPictureInPicture?.().catch(() => { });
                }
            });
            rightCtrls.appendChild(pipBtn);
        }
        const fsBtn = document.createElement('button');
        fsBtn.type = 'button';
        fsBtn.className = 'media-ctrl-btn';
        fsBtn.title = 'Fullscreen (F)';
        fsBtn.setAttribute('aria-label', 'Toggle fullscreen');
        fsBtn.appendChild(makeSvgIcon(ICON_FULLSCREEN));
        fsBtn.addEventListener('click', () => {
            if (document.fullscreenElement) {
                void document.exitFullscreen().catch(() => { });
            }
            else {
                void stageWrap.requestFullscreen?.().catch(() => { });
            }
        });
        rightCtrls.appendChild(fsBtn);
        ctrlRow.appendChild(rightCtrls);
        overlay.appendChild(ctrlRow);
        stageWrap.appendChild(overlay);
        root.appendChild(stageWrap);
        const footerBar = document.createElement('div');
        footerBar.className = 'media-video-footer';
        metaChipsEl = document.createElement('div');
        metaChipsEl.className = 'media-meta-chips';
        renderMetadataChipsInto(metaChipsEl, latestMeta, opts.relPath, opts.size);
        footerBar.appendChild(metaChipsEl);
        footerBar.appendChild(buildActionButtonsRow(opts));
        root.appendChild(footerBar);
        // Auto-hiding controls FSM: Paused -> visible; Playing -> hide after 2.5s idle
        const showControlsTemporarily = () => {
            stageWrap.classList.add('is-controls-visible');
            clearOverlayTimer();
            if (!videoEl.paused) {
                overlayTimer = window.setTimeout(() => {
                    if (!videoEl.paused && !scrubbing) {
                        stageWrap.classList.remove('is-controls-visible');
                    }
                }, 2500);
            }
        };
        stageWrap.addEventListener('pointermove', showControlsTemporarily);
        stageWrap.addEventListener('pointerleave', () => {
            clearOverlayTimer();
            if (!videoEl.paused && !scrubbing) {
                stageWrap.classList.remove('is-controls-visible');
            }
        });
        videoEl.addEventListener('play', showControlsTemporarily);
        videoEl.addEventListener('pause', () => {
            clearOverlayTimer();
            stageWrap.classList.add('is-controls-visible');
        });
    }
    // Keyboard shortcuts when media player is focused
    const onKeyDown = (e) => {
        if (e.metaKey || e.ctrlKey || e.altKey)
            return;
        if (e.target instanceof HTMLInputElement && e.target !== scrub && e.target !== volSlider)
            return;
        if (e.key === ' ' || e.key.toLowerCase() === 'k') {
            e.preventDefault();
            togglePlay();
        }
        else if (e.key === 'ArrowLeft' || e.key.toLowerCase() === 'j') {
            e.preventDefault();
            seekBy(-10);
        }
        else if (e.key === 'ArrowRight' || e.key.toLowerCase() === 'l') {
            e.preventDefault();
            seekBy(10);
        }
        else if (e.key.toLowerCase() === 'm') {
            e.preventDefault();
            muteBtn.click();
        }
        else if (e.key.toLowerCase() === 'r') {
            e.preventDefault();
            loopBtn.click();
        }
        else if (e.key.toLowerCase() === 'f' && mediaEl instanceof HTMLVideoElement) {
            e.preventDefault();
            const wrap = root.querySelector('.media-video-stage');
            if (document.fullscreenElement)
                void document.exitFullscreen().catch(() => { });
            else
                void wrap?.requestFullscreen?.().catch(() => { });
        }
    };
    root.addEventListener('keydown', onKeyDown);
    mediaEl.addEventListener('loadedmetadata', () => {
        if (mediaEl instanceof HTMLVideoElement && mediaEl.videoWidth > 0 && !latestMeta.width) {
            latestMeta = { ...latestMeta, width: mediaEl.videoWidth, height: mediaEl.videoHeight };
            if (metaChipsEl)
                renderMetadataChipsInto(metaChipsEl, latestMeta, opts.relPath, opts.size);
        }
        syncTimeline();
        const durLabel = Number.isFinite(mediaEl.duration) && mediaEl.duration > 0
            ? ` · ${formatMediaClock(mediaEl.duration)}`
            : '';
        opts.onStatusUpdate(`${languageLabelForPath(opts.relPath)}${durLabel} · ${formatMediaBytes(opts.size)}`);
    });
    mediaEl.addEventListener('play', syncPlayIcon);
    mediaEl.addEventListener('pause', syncPlayIcon);
    mediaEl.addEventListener('ended', syncPlayIcon);
    mediaEl.addEventListener('timeupdate', syncTimeline);
    mediaEl.addEventListener('durationchange', syncTimeline);
    mediaEl.addEventListener('volumechange', syncVolumeIcon);
    // Graceful decode/codec failure fallback
    mediaEl.addEventListener('error', () => {
        if (abortCtrl.signal.aborted)
            return;
        clearOverlayTimer();
        const codecHint = latestMeta.videoCodec || latestMeta.audioCodec
            ? ` (${[latestMeta.videoCodec, latestMeta.audioCodec].filter(Boolean).join(' / ')})`
            : '';
        const reason = `This browser cannot decode ${languageLabelForPath(opts.relPath)}${codecHint} inline. Open it in your OS media player or download it.`;
        container.textContent = '';
        container.appendChild(buildFallbackCard(opts, reason, latestMeta));
        opts.onStatusUpdate(`${languageLabelForPath(opts.relPath)} · External player recommended`);
    });
    syncPlayIcon();
    syncVolumeIcon();
    container.appendChild(root);
    // Async metadata enrichment via optional server ffprobe
    void fetch(apiUrl(`/api/file/media-meta?path=${encodeURIComponent(opts.relPath)}`), {
        headers: authHeaders(),
        signal: abortCtrl.signal
    })
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => {
        if (!data || abortCtrl.signal.aborted)
            return;
        latestMeta = { ...latestMeta, ...data };
        if (metaChipsEl)
            renderMetadataChipsInto(metaChipsEl, latestMeta, opts.relPath, opts.size);
        if (noAudioBadge && data.hasAudio === false) {
            noAudioBadge.hidden = false;
            muteBtn.disabled = true;
        }
        syncTimeline();
    })
        .catch(() => { });
    activeCleanup = () => {
        abortCtrl.abort();
        clearOverlayTimer();
        if (audioCtx) {
            void audioCtx.close().catch(() => { });
            audioCtx = null;
        }
        try {
            mediaEl.pause();
            mediaEl.removeAttribute('src');
            mediaEl.load();
        }
        catch {
            // ignore teardown errors
        }
        container.textContent = '';
    };
}
