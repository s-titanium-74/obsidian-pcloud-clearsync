import type { App, MarkdownView } from "obsidian";
import { DeferredEdit } from "./errors";
import { checkSignal } from "./paths";

export function isMarkdown(path: string): boolean {
    return /\.(md|markdown)$/i.test(path);
}

// Keep any leading BOM as a character so encoding the string reproduces the bytes.
function text(data: Uint8Array): string {
    let value: string;
    try {
        value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data);
    } catch {
        throw new DeferredEdit();
    }
    if (value.includes("\0")) throw new DeferredEdit();
    return value;
}

function compareEditors(app: App, path: string, expected: string | null): void {
    for (const leaf of app.workspace.getLeavesOfType("markdown")) {
        // Unloaded tabs have no editor or pending input.
        if (leaf.isDeferred) continue;
        const view = leaf.view as MarkdownView;
        if (view.file?.path !== path) continue;
        // Obsidian presents CRLF as LF in the editor. Keep disk comparisons exact.
        const value = view.editor?.getValue();
        if (expected === null || (value !== expected && value !== expected.replace(/\r\n/g, "\n"))) {
            throw new DeferredEdit();
        }
    }
}

export function checkEdits(app: App, path: string, data: Uint8Array | null): void {
    if (isMarkdown(path)) compareEditors(app, path, data && text(data));
}

export function prepareMarkdown(app: App, path: string, original: Uint8Array, data: Uint8Array, signal: AbortSignal) {
    const before = text(original);
    const after = text(data);
    const vault = app.vault;
    const file = vault.getFileByPath(path);
    const check = () => {
        checkSignal(signal);
        if (!file || file.path !== path || vault.getFileByPath(path) !== file) throw new DeferredEdit();
        compareEditors(app, path, before);
    };
    if (!file) throw new DeferredEdit();
    check();
    return async () => {
        check();
        await vault.process(file, current => {
            check();
            if (current !== before) throw new DeferredEdit();
            return after;
        });
    };
}
