import test from 'node:test';
import assert from 'node:assert/strict';
import {
    splitEditChunks,
    diffPromptMessages,
    capturePromptTail,
    matchesCapturedPrompt,
    formatPromptInspectMarkdown,
} from '../lib.js';

test('splitEditChunks isolates appended suffix and trimmed suffix cleanly', () => {
    const append = splitEditChunks(
        '<final_gate>\nStay in scene.\n</final_gate>',
        '<final_gate>\nStay in scene.\n</final_gate>\n\n<omega_finish>\nEnd on story.\n</omega_finish>',
    );
    assert.equal(append.removedPart, '');
    assert.equal(append.addedPart.trim(), '<omega_finish>\nEnd on story.\n</omega_finish>');

    const trim = splitEditChunks(
        'ซิลเวอร์หัวเราะเบาๆ\n\n<love>\nHT 88\n</love>',
        '\n\n\nซิลเวอร์หัวเราะเบาๆ',
    );
    assert.ok(trim.removedPart.includes('<love>'));
});

test('diffPromptMessages distinguishes added Last Boss, appended omega_finish, trimmed replies, and removed messages', () => {
    const before = [
        { role: 'system', content: '', text: 'Main prompt — stay sharp and creative.' },
        { role: 'assistant', text: 'ซิลเวอร์หัวเราะเบาๆ ในห้องรับรองหมายเลขเจ็ด\n<love>\nHT 88\n</love>' },
        { role: 'system', text: 'temporary empty-ish marker to remove completely' },
        { role: 'user', text: 'สวัสดีซิลเวอร์' },
        { role: 'system', text: '<final_gate>\nLast constraints before output.\n</final_gate>' },
    ];
    const after = [
        { role: 'system', text: 'Main prompt — stay sharp and creative.' },
        { role: 'assistant', text: 'ซิลเวอร์หัวเราะเบาๆ ในห้องรับรองหมายเลขเจ็ด' },
        { role: 'user', text: 'สวัสดีซิลเวอร์' },
        { role: 'system', text: '<final_gate>\nLast constraints before output.\n</final_gate>\n\n<omega_finish>\nBoot order.\n</omega_finish>' },
        { role: 'user', text: '[SCENE LOCK]\nNo door knocks.' },
    ];

    const diff = diffPromptMessages(before, after);
    assert.equal(diff.added.length, 1);
    assert.equal(diff.added[0].role, 'user');
    assert.equal(diff.added[0].index, 4);
    assert.equal(diff.added[0].text, '[SCENE LOCK]\nNo door knocks.');

    assert.equal(diff.removed.length, 1);
    assert.equal(diff.removed[0].text, 'temporary empty-ish marker to remove completely');

    assert.equal(diff.edited.length, 2);
    const omega = diff.edited.find(e => e.role === 'system');
    assert.equal(omega.op, 'append');
    assert.equal(omega.addedPart, '<omega_finish>\nBoot order.\n</omega_finish>');
    assert.equal(omega.removedPart, '');

    const trimmed = diff.edited.find(e => e.role === 'assistant');
    assert.equal(trimmed.op, 'trim');
    assert.ok(trimmed.removedPart.includes('<love>'));
});

test('capturePromptTail captures the last N messages with indices and full text', () => {
    const after = [
        { role: 'system', text: 'A' },
        { role: 'user', text: 'B' },
        { role: 'system', text: '<final_gate>\n<omega_finish>' },
        { role: 'user', text: '[Last Boss]' },
    ];
    const tail = capturePromptTail(after, { limit: 2 });
    assert.equal(tail.length, 2);
    assert.equal(tail[0].index, 2);
    assert.equal(tail[1].index, 3);
    assert.equal(tail[1].role, 'user');
    assert.equal(tail[1].text, '[Last Boss]');
});

test('matchesCapturedPrompt matches same chat generation and rejects unrelated generateRaw calls', () => {
    const before = [
        { role: 'system', text: 'You are the Narrator — main system prompt for this story.' },
        { role: 'user', text: 'สวัสดีซิลเวอร์ วันนี้เป็นไงบ้าง' },
        { role: 'system', text: '<final_gate>' },
    ];
    const same = [
        { role: 'system', content: 'You are the Narrator — main system prompt for this story.' },
        { role: 'user', content: 'สวัสดีซิลเวอร์ วันนี้เป็นไงบ้าง' },
        { role: 'system', content: '<final_gate>\n<omega_finish>' },
        { role: 'user', content: '[Last Boss]' },
    ];
    const raw = [
        { role: 'system', content: 'You are the Scout for Ouroboros.' },
        { role: 'user', content: 'Extract seeds as JSON.' },
    ];
    assert.equal(matchesCapturedPrompt(same, before), true);
    assert.equal(matchesCapturedPrompt(raw, before), false);
});

test('formatPromptInspectMarkdown prints added, edited, removed, and tail sections clearly', () => {
    const md = formatPromptInspectMarkdown({
        stage: 'CHAT_COMPLETION_SETTINGS_READY',
        mods: {
            totalBefore: 5,
            totalAfter: 5,
            added: [{ index: 4, total: 5, role: 'user', chars: 11, tok: 5, text: '[Last Boss]' }],
            edited: [{ index: 3, total: 5, role: 'system', op: 'append', deltaTok: 120, addedPart: '<omega_finish>', removedPart: '', removedChars: 0 }],
            removed: [],
        },
        tail: [{ index: 4, total: 5, role: 'user', tok: 5, text: '[Last Boss]' }],
    });
    assert.match(md, /CHAT_COMPLETION_SETTINGS_READY/);
    assert.match(md, /เพิ่มใหม่ \(1\)/);
    assert.match(md, /<omega_finish>/);
    assert.match(md, /ท้ายสุดก่อนส่ง API/);
    assert.match(md, /\[Last Boss\]/);
});
