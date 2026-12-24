/** Copy plain text. The caller owns feedback and any manual copy UI. */
export async function copyText(text) {
    try {
        if (window.isSecureContext && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch { /* Fall back when clipboard permission is denied. */ }

    const previous = document.activeElement;
    const area = document.createElement('textarea');
    try {
        area.value = text;
        area.readOnly = true;
        area.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px;';
        document.body.append(area);
        area.focus({ preventScroll: true });
        area.select();
        area.setSelectionRange(0, area.value.length);
        return document.execCommand?.('copy') === true;
    } catch {
        return false;
    } finally {
        const restore = document.activeElement === area;
        area.remove();
        if (restore && previous?.isConnected) {
            try { previous.focus({ preventScroll: true }); } catch { /* Best effort. */ }
        }
    }
}
