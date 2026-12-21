// Pure prompt-diff and tail-inspection logic for Lore Lens.
// No DOM and no SillyTavern imports so this module runs directly under `node --test`.

function capText(text, max) {
    const s = String(text ?? '');
    if (!max || s.length <= max) return s;
    return `${s.slice(0, max)}…`;
}

function flatSnippet(text, max = 90) {
    const s = String(text ?? '').trim().replace(/\s+/g, ' ');
    return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Longest common prefix/suffix split to isolate the exact inserted and removed chunks of an edited message. */
export function splitEditChunks(beforeText, afterText) {
    const a = String(beforeText ?? '');
    const b = String(afterText ?? '');
    const minLen = Math.min(a.length, b.length);
    let prefix = 0;
    while (prefix < minLen && a.charCodeAt(prefix) === b.charCodeAt(prefix)) prefix++;
    let suffix = 0;
    const remA = a.length - prefix;
    const remB = b.length - prefix;
    const maxSuffix = Math.min(remA, remB);
    while (suffix < maxSuffix && a.charCodeAt(a.length - 1 - suffix) === b.charCodeAt(b.length - 1 - suffix)) suffix++;
    const removedPart = a.slice(prefix, a.length - suffix);
    const addedPart = b.slice(prefix, b.length - suffix);
    return { prefixLen: prefix, suffixLen: suffix, removedPart, addedPart };
}

function overlapScore(a, b) {
    const s1 = String(a ?? '');
    const s2 = String(b ?? '');
    if (!s1 || !s2) return 0;
    const { prefixLen, suffixLen } = splitEditChunks(s1, s2);
    const shared = prefixLen + suffixLen;
    const shorter = Math.min(s1.length, s2.length);
    if (shared >= 24 || (shorter > 0 && shared / shorter >= 0.45)) {
        return shared / Math.max(s1.length, s2.length);
    }
    // Check substring containment when a wrapper was added around the whole message.
    const probe = s1.length <= s2.length ? s1.trim() : s2.trim();
    const hay = s1.length <= s2.length ? s2 : s1;
    if (probe.length >= 24 && hay.includes(probe.slice(0, Math.min(probe.length, 80)))) {
        return probe.length / Math.max(s1.length, s2.length);
    }
    return 0;
}

/**
 * Diff `before` (CHAT_COMPLETION_PROMPT_READY first listener) against `after`
 * (GENERATE_AFTER_DATA / CHAT_COMPLETION_SETTINGS_READY last listener).
 *
 * Classifies changes into:
 * - `added`: newly inserted messages (with final index, role, full/capped text)
 * - `edited`: existing messages modified in place (e.g. `<omega_finish>` appended to `<final_gate>`,
 *   or trackers stripped from past assistant replies), isolating the exact `addedPart` and `removedPart`
 * - `removed`: messages completely deleted
 */
export function diffPromptMessages(before, after, { maxText = 8000 } = {}) {
    const B = Array.isArray(before) ? before : [];
    const A = Array.isArray(after) ? after : [];

    // Step 1: exact (role, text) matching, preferring nearest index.
    const matchedB = new Array(B.length).fill(false);
    const matchedA = new Array(A.length).fill(false);
    const byKey = new Map();
    for (let i = 0; i < B.length; i++) {
        const k = `${B[i]?.role ?? ''}\u0001${B[i]?.text ?? ''}`;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(i);
    }
    for (let j = 0; j < A.length; j++) {
        const k = `${A[j]?.role ?? ''}\u0001${A[j]?.text ?? ''}`;
        const list = byKey.get(k);
        if (list?.length) {
            // Pick the earliest unmatched index in `before` for stable order.
            const bi = list.shift();
            matchedB[bi] = true;
            matchedA[j] = true;
        }
    }

    const unmatchedB = [];
    const unmatchedA = [];
    for (let i = 0; i < B.length; i++) if (!matchedB[i]) unmatchedB.push(i);
    for (let j = 0; j < A.length; j++) if (!matchedA[j]) unmatchedA.push(j);

    // Step 2: pair edited messages (same role + strong text overlap).
    const usedB = new Set();
    const usedA = new Set();
    const edited = [];

    for (const aj of unmatchedA) {
        const am = A[aj];
        let bestBi = -1;
        let bestScore = 0;
        for (const bi of unmatchedB) {
            if (usedB.has(bi)) continue;
            const bm = B[bi];
            if ((bm?.role ?? '') !== (am?.role ?? '')) continue;
            const score = overlapScore(bm?.text, am?.text);
            if (score > bestScore) {
                bestScore = score;
                bestBi = bi;
            }
        }
        if (bestBi >= 0) {
            usedB.add(bestBi);
            usedA.add(aj);
            const bm = B[bestBi];
            const { addedPart, removedPart } = splitEditChunks(bm?.text, am?.text);
            const hasAdd = addedPart.trim().length > 0;
            const hasRem = removedPart.trim().length > 0;
            const op = hasAdd && !hasRem ? 'append' : !hasAdd && hasRem ? 'trim' : 'edit';
            edited.push({
                kind: 'edited',
                op,
                beforeIndex: bestBi,
                index: aj,
                total: A.length,
                role: String(am?.role ?? ''),
                addedPart: capText(addedPart.trim(), maxText),
                removedPart: capText(removedPart.trim(), maxText),
                addedChars: addedPart.trim().length,
                removedChars: removedPart.trim().length,
                snippet: flatSnippet(hasAdd ? addedPart : hasRem ? removedPart : am?.text, 96),
                beforeChars: String(bm?.text ?? '').length,
                afterChars: String(am?.text ?? '').length,
            });
        }
    }

    // Step 3: remaining unmatched `after` = genuinely added messages.
    const added = [];
    for (const aj of unmatchedA) {
        if (usedA.has(aj)) continue;
        const am = A[aj];
        const raw = String(am?.text ?? '');
        added.push({
            kind: 'added',
            index: aj,
            total: A.length,
            role: String(am?.role ?? ''),
            chars: raw.length,
            snippet: flatSnippet(raw, 96),
            text: capText(raw, maxText),
        });
    }

    // Step 4: remaining unmatched `before` = completely removed messages.
    const removed = [];
    for (const bi of unmatchedB) {
        if (usedB.has(bi)) continue;
        const bm = B[bi];
        const raw = String(bm?.text ?? '');
        removed.push({
            kind: 'removed',
            index: bi,
            total: B.length,
            role: String(bm?.role ?? ''),
            chars: raw.length,
            snippet: flatSnippet(raw, 96),
            text: capText(raw, maxText),
        });
    }

    return {
        added,
        edited,
        removed,
        totalBefore: B.length,
        totalAfter: A.length,
    };
}

/** Capture the last `limit` messages of the final outgoing prompt for tail verification. */
export function capturePromptTail(after, { limit = 6, maxText = 8000 } = {}) {
    if (!Array.isArray(after) || !after.length) return [];
    const n = Math.max(1, Number(limit) || 6);
    const start = Math.max(0, after.length - n);
    const out = [];
    for (let i = start; i < after.length; i++) {
        const m = after[i];
        const raw = String(m?.text ?? '');
        out.push({
            index: i,
            total: after.length,
            role: String(m?.role ?? '?'),
            chars: raw.length,
            snippet: flatSnippet(raw, 96),
            text: capText(raw, maxText),
        });
    }
    return out;
}

/**
 * Verify that `messages` from CHAT_COMPLETION_SETTINGS_READY belongs to the same
 * chat generation captured in `before` (guards against unrelated `generateRaw()` calls).
 */
export function matchesCapturedPrompt(messages, before, textOf = (c) => String(c ?? '')) {
    if (!Array.isArray(messages) || !messages.length || !Array.isArray(before) || !before.length) return false;
    if (messages.length < Math.max(1, Math.min(before.length, 3))) return false;
    const b0 = String(before[0]?.text ?? '').trim().slice(0, 120);
    const m0 = textOf(messages[0]?.content).trim().slice(0, 120);
    if (b0 && messages[0]?.role === before[0]?.role && m0 === b0) return true;
    // Fallback: match the latest user message in `before`.
    let lastUser = '';
    for (let i = before.length - 1; i >= 0; i--) {
        if (before[i]?.role === 'user') {
            const t = String(before[i]?.text ?? '').trim();
            if (t) { lastUser = t.slice(0, 120); break; }
        }
    }
    if (!lastUser) return false;
    for (let i = messages.length - 1; i >= Math.max(0, messages.length - 10); i--) {
        if (messages[i]?.role === 'user' && textOf(messages[i]?.content).trim().slice(0, 120) === lastUser) return true;
    }
    return false;
}

/** Format post-assembly diff and prompt tail as readable Markdown for copying/debugging. */
export function formatPromptInspectMarkdown(rec) {
    const L = [];
    const mods = rec?.mods;
    const tail = rec?.tail;
    L.push(`# Prompt Inspector (Lore Lens)${rec?.stage ? ` · ${rec.stage}` : ''}`);
    L.push('');
    if (mods) {
        L.push(`## ถูกแก้หลังประกอบ prompt (ก่อน ${mods.totalBefore} → หลัง ${mods.totalAfter} ข้อความ)`);
        L.push('');
        if (mods.added?.length) {
            L.push(`### เพิ่มใหม่ (${mods.added.length})`);
            for (const m of mods.added) {
                L.push(`\n**#${m.index}/${m.total} · ${m.role}** (${m.tok != null ? `${m.tok} tok · ` : ''}${m.chars} chars)\n\`\`\`text\n${m.text}\n\`\`\``);
            }
            L.push('');
        }
        if (mods.edited?.length) {
            const appended = mods.edited.filter(e => e.addedPart);
            const trimmedOnly = mods.edited.filter(e => !e.addedPart && e.removedPart);
            L.push(`### ถูกแก้ (${mods.edited.length}: ต่อท้าย/แก้เนื้อหา ${appended.length} · ตัดส่วนเกิน ${trimmedOnly.length})`);
            for (const e of appended) {
                L.push(`\n**#${e.index}/${e.total} · ${e.role}** (${e.op}${e.deltaTok != null ? ` · ${e.deltaTok >= 0 ? '+' : ''}${e.deltaTok} tok` : ''})`);
                if (e.addedPart) L.push(`ส่วนที่เพิ่ม:\n\`\`\`text\n${e.addedPart}\n\`\`\``);
                if (e.removedPart) L.push(`ส่วนที่ถูกตัด:\n\`\`\`text\n${e.removedPart}\n\`\`\``);
            }
            if (trimmedOnly.length) {
                L.push(`\nข้อความที่ถูกตัดส่วนเกินออกเท่านั้น (${trimmedOnly.length} ข้อความ): ${trimmedOnly.map(e => `#${e.index} ${e.role} (-${e.removedChars} chars)`).join(', ')}`);
            }
            L.push('');
        }
        if (mods.removed?.length) {
            L.push(`### ถูกเอาออก (${mods.removed.length})`);
            for (const m of mods.removed) {
                L.push(`\n**#${m.index}/${m.total} · ${m.role}** (${m.chars} chars)\n\`\`\`text\n${m.text}\n\`\`\``);
            }
            L.push('');
        }
    }
    if (tail?.length) {
        L.push(`## ท้ายสุดก่อนส่ง API (${tail.length} ข้อความสุดท้าย)`);
        for (const m of tail) {
            L.push(`\n### #${m.index}/${m.total} · ${m.role}${m.tok != null ? ` · ${m.tok} tok` : ''}\n\`\`\`text\n${m.text}\n\`\`\``);
        }
        L.push('');
    }
    return L.join('\n').trim() + '\n';
}

/**
 * Collects World Info scan activations, cuts, and recursion texts across loops in a single turn
 * while deduplicating by `k` (`${world}.${uid}`) and tracking mid-loop re-activation anomalies.
 */
export function createScanCollector() {
    const activations = [];
    const cutsRaw = [];
    const recursion = [];
    const actByKey = new Map();
    const cutByKey = new Map();
    const recSeen = new Set();
    const repeats = new Map();

    function touchRepeat(k, loop, state, outcome) {
        let rep = repeats.get(k);
        if (!rep) {
            rep = {
                k,
                count: 0,
                firstLoop: loop,
                lastLoop: loop,
                loops: [],
                lastState: state,
                outcomes: [],
                removedMidLoop: false,
            };
            repeats.set(k, rep);
        }
        rep.count++;
        if (loop < rep.firstLoop) rep.firstLoop = loop;
        if (loop > rep.lastLoop) rep.lastLoop = loop;
        if (rep.loops[rep.loops.length - 1] !== loop) rep.loops.push(loop);
        rep.lastState = state;
        if (!rep.outcomes.includes(outcome)) rep.outcomes.push(outcome);
        if (rep.count > 1) rep.removedMidLoop = true;
        return rep;
    }

    return {
        activations,
        cutsRaw,
        recursion,
        repeats,
        record({ k, entry, outcome, why = null, loop = 1, state = 1, sticky = false, recursionItem = null }) {
            const tag = outcome === 'cut' ? `cut:${why ?? 'other'}` : 'activated';
            touchRepeat(k, loop, state, tag);
            if (outcome === 'cut') {
                const ck = `${k}\u0000${why ?? 'other'}`;
                if (!cutByKey.has(ck)) {
                    const item = { entry, why, loop, state };
                    cutByKey.set(ck, item);
                    cutsRaw.push(item);
                }
                return;
            }
            if (!actByKey.has(k)) {
                const item = { entry, loop, state, sticky };
                actByKey.set(k, item);
                activations.push(item);
            }
            if (recursionItem && !recSeen.has(k)) {
                recSeen.add(k);
                recursion.push(recursionItem);
            }
        },
        reconcileFinal(finalActivated) {
            if (!finalActivated) return;
            const hasKey = typeof finalActivated.has === 'function'
                ? k => finalActivated.has(k)
                : k => Array.isArray(finalActivated) && finalActivated.includes(k);
            for (const k of actByKey.keys()) {
                if (!hasKey(k)) {
                    const rep = repeats.get(k);
                    if (rep) rep.removedMidLoop = true;
                }
            }
        },
        repeatFor(k) {
            const rep = repeats.get(k);
            if (!rep || (rep.count <= 1 && !rep.removedMidLoop)) return null;
            return {
                count: rep.count,
                firstLoop: rep.firstLoop,
                lastLoop: rep.lastLoop,
                loops: rep.loops.length <= 12 ? [...rep.loops] : [...rep.loops.slice(0, 6), ...rep.loops.slice(-6)],
                lastState: rep.lastState,
                outcomes: [...rep.outcomes],
                removedMidLoop: rep.removedMidLoop,
            };
        },
        summary() {
            let repeatedEntries = 0;
            let totalRepeats = 0;
            let removedEntries = 0;
            for (const rep of repeats.values()) {
                if (rep.count > 1) {
                    repeatedEntries++;
                    totalRepeats += rep.count;
                } else if (rep.removedMidLoop) {
                    removedEntries++;
                }
            }
            return { repeatedEntries, totalRepeats, removedEntries };
        },
    };
}

/** Thai diagnostic explanation for an entry that repeated across scan loops or was removed before prompt assembly. */
export function formatRepeatWarningTh(rep) {
    if (!rep || (rep.count <= 1 && !rep.removedMidLoop)) return '';
    if (rep.count > 1) {
        const range = rep.firstLoop === rep.lastLoop ? `รอบที่ ${rep.firstLoop}` : `รอบที่ ${rep.firstLoop}–${rep.lastLoop}`;
        return `เอนทรีนี้ถูกสแกนและติดซ้ำ ${rep.count} รอบในการสแกนเดียว (${range}): มักเกิดจาก extension อื่นลบเอนทรีออกจาก activated กลางลูป (เช่น overCap / cap ต่อเทิร์นที่น้อยกว่าจำนวน constant) ทำให้ ST คิดว่ายังไม่เคยสแกนและดึงกลับมาซ้ำ`;
    }
    return `เอนทรีนี้ถูกสแกนติดในรอบที่ ${rep.firstLoop} แต่ถูกตัดออกจาก activated ก่อนส่งเข้า prompt (เช่น จาก overCap / จำกัดเอนทรีต่อเทิร์น หรือเบรกฉุกเฉินของ extension อื่น)`;
}

/**
 * Deduplicate items within a single scan by key so legacy IndexedDB records with repeated rows
 * never inflate per-chat aggregate() counts.
 */
export function dedupeScanItems(items, keyOf = x => x?.k) {
    const unique = [];
    const repeatCounts = new Map();
    const seen = new Set();
    for (const item of items ?? []) {
        const k = keyOf(item);
        if (k == null) { unique.push(item); continue; }
        repeatCounts.set(k, (repeatCounts.get(k) ?? 0) + 1);
        if (seen.has(k)) continue;
        seen.add(k);
        unique.push(item);
    }
    return { unique, repeatCounts };
}

