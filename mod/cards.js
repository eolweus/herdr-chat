import { div } from "gpui-kit";
import { v_flex, h_flex, Input, InputState, Scrollbar } from "gpui-base";
import { codeBlock, diffBlock, markdown } from "./markdown.js";
import { plainText } from "./plain.js";
import { AGENTS } from "./composer.js";
import { chatInfo } from "./chats.js";

function button(id, label, t, kind, fn) {
  const primary = kind === "primary";
  return div().id(id).px(12).py(6).rounded(8).cursor_pointer().text_size(12.5)
    .bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : kind === "danger" ? t.blocked : t.foreground)
    .border_1().border_color(primary ? t.solid : t.border)
    .hover((s) => s.opacity(0.85)).on_click(fn).child(label);
}

function card(t, pending) {
  return v_flex().w_full().gap(10).p(14).rounded(12).border_1()
    .border_color(pending ? t.accent : t.border).bg(t.surface);
}

const settled = (text, t) => div().text_size(12).text_color(t.dim).child(text);

const UNPROMPTED = {
  message: "The last message here came from another chat or a script, not from you.",
  self: "Claude is continuing on its own, without a new message from you.",
};

export function permissionCard(item, t, view) {
  const pending = item.state === "pending";
  if (!pending && !item.plan) {
    const ok = item.state === "allowed";
    return h_flex().w_full().px(22).py(4).gap(8).items_center().text_size(12.5).text_color(t.dim).min_w(0)
      .child(div().flex_none().text_color(ok ? t.done : t.blocked).child(ok ? "✓" : "✕"))
      .child(div().flex_none().child(`${ok ? item.screen?.ok ? "Screened and allowed" : "Allowed" : "Denied"} ${item.tool}`))
      .child(div().flex_1().min_w(0).truncate().child(item.meta));
  }
  const title = item.tool === "ExitPlanMode" ? (pending ? "Ready to code?" : "Plan") : `Allow ${item.tool}?`;
  return v_flex().w_full().px(22).py(6).child(card(t, pending)
    .child(h_flex().gap(8).items_baseline().min_w(0)
      .child(div().flex_none().text_size(13.5).font_semibold().child(title))
      .when(Boolean(item.meta), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(item.meta))))
    .when(pending && Boolean(UNPROMPTED[item.unprompted]), (el) => el.child(div().text_size(12).text_color(t.working).child(UNPROMPTED[item.unprompted])))
    .when(Boolean(item.screen && !item.screen.ok), (el) => el.child(div().text_size(12.5).text_color(t.blocked).child(`The screen asks you: ${item.screen.reason}`)))
    .when(Boolean(item.plan), (el) => el.child(div().max_h(420).overflow_hidden().child(markdown(item.id, item.plan, t, view.codes, { size: 13, onSelect: view.onSelect, links: view.links, onLink: (href, cx) => view.openLink(href, cx), onCopy: (id, code, cx) => view.copyText(id, code, cx), copied: view.copied }))))
    .when(Boolean(item.detail) && ["Edit", "MultiEdit", "Write"].includes(item.tool), (el) => el.child(diffBlock(item.id, item.detail, t, view.mono, { maxLines: 24, onSelect: view.onSelect })))
    .when(Boolean(item.detail) && !["Edit", "MultiEdit", "Write"].includes(item.tool) && Boolean(view.codes.peek(`detail:${item.id}`)), (el) =>
      el.child(codeBlock(view.codes.peek(`detail:${item.id}`), item.detail, t, { maxLines: 24, id: `detail-${item.id}`, onSelect: view.onSelect, onCopy: (id, code, cx) => view.copyText(id, code, cx), copied: view.copied })))
    .child(pending
      ? v_flex().gap(6)
        .child(h_flex().gap(8)
          .child(button(`allow-${item.id}`, item.tool === "ExitPlanMode" ? "Start coding" : "Allow once", t, "primary", (_e, cx) => view.answer({ item: item.id, decision: "once" }, cx)))
          .when(item.remember, (el) => el.child(button(`session-${item.id}`, "Allow for this session", t, "", (_e, cx) => view.answer({ item: item.id, decision: "session" }, cx))))
          .child(button(`deny-${item.id}`, item.tool === "ExitPlanMode" ? "Keep planning" : "Deny", t, "danger", (_e, cx) => view.answer({ item: item.id, decision: "deny" }, cx))))
        .child(div().text_size(11.5).text_color(t.dim).child(`Or type below to deny and tell ${view.agent()} what to do instead`))
      : settled(item.tool === "ExitPlanMode" ? (item.state === "allowed" ? "Approved" : "Kept planning") : item.state === "allowed" ? "Allowed" : "Denied", t)));
}

export function questionCard(item, t, view) {
  const pending = item.state === "pending";
  const picks = view.picks.get(item.id) ?? {};
  const inputs = view.otherInputs.get(item.id) ?? [];
  const total = item.questions.length;
  const single = total === 1 && !item.questions[0].multiSelect;
  const page = Math.min(view.qPage.get(item.id) ?? 0, total - 1);
  const answered = (q, qi) => (picks[q.question]?.size ?? 0) > 0 || Boolean(inputs[qi]?.value().trim());
  const shown = pending && total > 1 ? [[item.questions[page], page]] : item.questions.map((q, qi) => [q, qi]);
  const go = (to) => (_e, cx) => view.goQuestion(item, to, cx);
  const steps = h_flex().gap(4).items_center().children(item.questions.map((q, qi) =>
    div().id(`step-${item.id}-${qi}`).size(7).rounded(4).cursor_pointer().on_click(go(qi))
      .bg(qi === page ? t.accent : answered(q, qi) ? t.muted : t.border)));
  return v_flex().w_full().px(22).py(6).child(card(t, pending)
    .when(pending && total > 1, (el) => el.child(h_flex().gap(8).items_center()
      .child(div().text_size(11.5).text_color(t.dim).child(`Question ${page + 1} of ${total}`))
      .child(steps)))
    .children(shown.map(([q, qi]) => {
      const chosen = picks[q.question] ?? new Set();
      const answer = item.answers?.[q.question];
      return v_flex().gap(8)
        .child(h_flex().gap(8).items_start()
          .when(Boolean(q.header), (el) => el.child(div().flex_none().mt(1).px(6).py(1).rounded(5).bg(t.raised).text_size(11).text_color(t.muted).child(q.header)))
          .child(div().flex_1().min_w(0).font_semibold().child(plainText(`question-${item.id}-${qi}`, q.question, { size: 13.5, onSelect: view.onSelect }))))
        .child(!pending
          ? answer ? plainText(`answer-${item.id}-${qi}`, `→ ${answer}`, { size: 12, color: t.dim, onSelect: view.onSelect }) : settled("Skipped", t)
          : v_flex().gap(4)
            .children(q.options.map((o, oi) => {
              const on = chosen.has(o.label);
              return h_flex().id(`opt-${item.id}-${qi}-${oi}`).gap(10).px(10).py(7).rounded(8).cursor_pointer().items_center()
                .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background)
                .hover((s) => s.bg(t.hover))
                .on_click((_e, cx) => view.pick(item, q, o.label, single, cx))
                .child(div().w(16).flex_none().text_size(12).text_color(on ? t.accent : t.dim).child(q.multiSelect ? (on ? "☑" : "☐") : on ? "◉" : "○"))
                .child(v_flex().flex_1().min_w(0)
                  .child(div().text_size(13).child(o.label))
                  .when(Boolean(o.description), (el) => el.child(div().text_size(12).text_color(t.dim).child(o.description))));
            }))
            .when(Boolean(inputs[qi]), (el) => el.child(
              h_flex().h(32).px(10).items_center().rounded(8).border_1().border_color(t.border).bg(t.background)
                .child(Input.new(inputs[qi]).flex_1().text_size(13)))));
    }))
    .when(pending, (el) => el.child(h_flex().gap(8).items_center()
      .when(total > 1 && page > 0, (el) => el.child(button(`back-${item.id}`, "Back", t, "", go(page - 1))))
      .when(total > 1 && page < total - 1, (el) => el.child(button(`next-${item.id}`, "Next", t, "primary", go(page + 1))))
      .when(!single && page === total - 1, (el) => el.child(button(`submit-${item.id}`, "Submit", t, "primary", (_e, cx) => view.submitQuestion(item, cx))))
      .when(single, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("Pick one, or type an answer and press Enter")))
      .child(div().flex_1())
      .child(button(`skip-${item.id}`, "Skip", t, "", (_e, cx) => view.answer({ item: item.id, answers: null }, cx))))));
}

// Answering question cards; hosts provide answer(a, cx) and the picks, qPage and otherInputs maps.
export const questionMethods = {
  prepareQuestion(item) {
    const inputs = item.questions.map((q) => {
      const s = InputState.new({ placeholder: "Something else…" });
      s.on("submit", (_e, cx) => {
        const qi = item.questions.indexOf(q);
        if (item.questions.length === 1 && !q.multiSelect && s.value().trim()) this.answer({ item: item.id, answers: { [q.question]: s.value().trim() } }, cx);
        else if (qi < item.questions.length - 1) this.goQuestion(item, qi + 1, cx);
        else this.submitQuestion(item, cx);
      });
      return s;
    });
    this.otherInputs.set(item.id, inputs);
  },

  pick(item, q, label, single, cx) {
    if (single) return this.answer({ item: item.id, answers: { [q.question]: label } }, cx);
    const picks = this.picks.get(item.id) ?? {};
    const set = picks[q.question] ?? new Set();
    if (q.multiSelect) set.has(label) ? set.delete(label) : set.add(label);
    else { set.clear(); set.add(label); }
    picks[q.question] = set;
    this.picks.set(item.id, picks);
    const qi = item.questions.indexOf(q);
    if (!q.multiSelect && qi < item.questions.length - 1) return this.goQuestion(item, qi + 1, cx);
    cx.notify();
  },

  goQuestion(item, page, cx) {
    this.qPage.set(item.id, Math.max(0, Math.min(page, item.questions.length - 1)));
    cx.notify();
  },

  submitQuestion(item, cx) {
    const picks = this.picks.get(item.id) ?? {};
    const inputs = this.otherInputs.get(item.id) ?? [];
    const answers = {};
    item.questions.forEach((q, i) => {
      const parts = [...(picks[q.question] ?? [])];
      const other = inputs[i]?.value().trim();
      if (other) parts.push(other);
      if (parts.length) answers[q.question] = parts.join(", ");
    });
    const missing = item.questions.findIndex((q) => !answers[q.question]);
    if (missing >= 0) return this.goQuestion(item, missing, cx);
    this.answer({ item: item.id, answers }, cx);
  },
};

const ELICIT_DONE = { accepted: ["✓", "Sent"], opened: ["↗", "Opened the link, waiting for it to finish"], completed: ["✓", "Done"], declined: ["✕", "Declined"], cancelled: ["✕", "Dismissed"] };

function fieldInput(item, f, form, t, view) {
  const val = form.values[f.key];
  const set = (v) => (_e, cx) => { form.values[f.key] = v; form.error = null; cx.notify(); };
  const option = (id, on, mark, text, fn) => h_flex().id(id).gap(8).px(10).py(5).rounded(8).cursor_pointer().items_center()
    .border_1().border_color(on ? t.accent : t.border).bg(on ? t.selected : t.background).hover((s) => s.bg(t.hover))
    .on_click(fn).child(div().text_size(12).text_color(on ? t.accent : t.dim).child(mark)).child(div().text_size(13).child(text));
  if (f.type === "boolean") return h_flex().child(option(`el-${item.id}-${f.key}`, val === true, val === true ? "☑" : "☐", val === true ? "Yes" : "No", set(val !== true)));
  if (f.type === "choice") return h_flex().gap(6).flex_wrap().children(f.options.map((o, i) =>
    option(`el-${item.id}-${f.key}-${i}`, val === o.value, val === o.value ? "◉" : "○", o.label, set(o.value))));
  if (f.type === "multi") {
    const picked = new Set(val ?? []);
    return h_flex().gap(6).flex_wrap().children(f.options.map((o, i) => option(`el-${item.id}-${f.key}-${i}`, picked.has(o.value), picked.has(o.value) ? "☑" : "☐", o.label,
      set(picked.has(o.value) ? [...picked].filter((v) => v !== o.value) : [...picked, o.value]))));
  }
  return h_flex().h(32).px(10).items_center().rounded(8).border_1().border_color(t.border).bg(t.background)
    .child(Input.new(form.inputs[f.key]).flex_1().text_size(13));
}

export function elicitationCard(item, t, view) {
  const pending = item.state === "pending";
  if (!pending) {
    const [mark, text] = ELICIT_DONE[item.state] ?? ["·", item.state];
    return h_flex().w_full().px(22).py(4).gap(8).items_center().text_size(12.5).text_color(t.dim).min_w(0)
      .child(div().flex_none().text_color(mark === "✕" ? t.blocked : t.done).child(mark))
      .child(div().flex_none().child(`${text} · ${item.label}`))
      .child(div().flex_1().min_w(0).truncate().child(item.title ?? item.message));
  }
  const form = view.forms.get(item.id);
  const decline = (_e, cx) => view.answer({ item: item.id, action: "decline" }, cx);
  return v_flex().w_full().px(22).py(6).child(card(t, true)
    .child(h_flex().gap(8).items_baseline().min_w(0)
      .child(div().flex_none().text_size(13.5).font_semibold().child(item.title ?? `${item.label} needs ${item.mode === "url" ? "you to open a link" : "some input"}`))
      .when(Boolean(item.title), (el) => el.child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(item.label))))
    .when(Boolean(item.message), (el) => el.child(plainText(`elicit-${item.id}`, item.message, { size: 13, onSelect: view.onSelect })))
    .when(item.mode === "url", (el) => el
      .child(div().px(10).py(6).rounded(8).bg(t.background).border_1().border_color(t.border).font_family(view.mono).text_size(12).text_color(t.muted).child(item.url ?? ""))
      .child(h_flex().gap(8)
        .child(button(`elopen-${item.id}`, "Open link", t, "primary", (_e, cx) => { if (item.url) cx.open_url(item.url); view.answer({ item: item.id, action: "accept" }, cx); }))
        .child(button(`eldecline-${item.id}`, "Decline", t, "danger", decline))))
    .when(item.mode === "form" && Boolean(form), (el) => el
      .children(item.fields.map((f) => v_flex().gap(4)
        .child(h_flex().gap(6).items_baseline()
          .child(div().text_size(12.5).font_semibold().child(f.label))
          .when(f.required, (el) => el.child(div().text_size(11.5).text_color(t.dim).child("required"))))
        .when(Boolean(f.description), (el) => el.child(div().text_size(12).text_color(t.dim).child(f.description)))
        .child(fieldInput(item, f, form, t, view))))
      .when(Boolean(form.error), (el) => el.child(div().text_size(12).text_color(t.blocked).child(form.error)))
      .child(h_flex().gap(8)
        .child(button(`elsend-${item.id}`, "Submit", t, "primary", (_e, cx) => view.submitElicit(item, cx)))
        .child(button(`eldecline-${item.id}`, "Decline", t, "danger", decline))))
    .child(div().text_size(11.5).text_color(t.dim).child(`Or type below to dismiss it and tell ${view.agent()} something else`)));
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function problem(f, v) {
  const empty = v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length);
  if (empty) return f.required && f.type !== "boolean" ? `${f.label} is required` : null;
  if (f.type === "number" || f.type === "integer") {
    const n = Number(v);
    if (!Number.isFinite(n) || (f.type === "integer" && !Number.isInteger(n))) return `${f.label} must be ${f.type === "integer" ? "a whole number" : "a number"}`;
    if (f.min !== undefined && n < f.min) return `${f.label} must be at least ${f.min}`;
    if (f.max !== undefined && n > f.max) return `${f.label} must be at most ${f.max}`;
  }
  if (f.type === "string") {
    if (f.min !== undefined && v.length < f.min) return `${f.label} needs at least ${f.min} characters`;
    if (f.max !== undefined && v.length > f.max) return `${f.label} takes at most ${f.max} characters`;
    if (f.format === "email" && !EMAIL.test(v)) return `${f.label} must be an email address`;
    if (f.format === "uri" && !/^[a-z][a-z0-9+.-]*:/i.test(v)) return `${f.label} must be a link`;
  }
  if (f.type === "multi") {
    if (f.min !== undefined && v.length < f.min) return `Pick at least ${f.min} for ${f.label}`;
    if (f.max !== undefined && v.length > f.max) return `Pick at most ${f.max} for ${f.label}`;
  }
  return null;
}

// Filling in elicitation forms; hosts provide answer(a, cx) and a forms map.
export const elicitMethods = {
  prepareElicit(item) {
    const form = { inputs: {}, values: {}, error: null };
    for (const f of item.fields) {
      if (f.default !== undefined) form.values[f.key] = f.type === "choice" ? String(f.default) : f.default;
      if (["string", "number", "integer"].includes(f.type)) {
        const s = InputState.new({ placeholder: f.format === "email" ? "name@example.com" : f.format === "date" ? "YYYY-MM-DD" : "" });
        if (f.default !== undefined) s.set_value(String(f.default));
        s.on("submit", (_e, cx) => this.submitElicit(item, cx));
        form.inputs[f.key] = s;
      }
    }
    this.forms.set(item.id, form);
  },

  submitElicit(item, cx) {
    const form = this.forms.get(item.id);
    if (!form) return;
    const values = { ...form.values };
    for (const [key, s] of Object.entries(form.inputs)) values[key] = s.value().trim();
    form.error = item.fields.map((f) => problem(f, values[f.key])).find(Boolean) ?? null;
    if (form.error) return cx.notify();
    this.answer({ item: item.id, action: "accept", content: values }, cx);
  },
};

// Why the engine held it, in words a person takes in at a glance. tone: flag (the screen objected), warn (it couldn't check), info (a rule).
export function heldReason(held) {
  const s = String(held ?? "");
  const tidy = (x) => x.trim().replace(/^<|>$/g, "").replace(/^./, (c) => c.toUpperCase());
  const f = s.match(/^flagged: ([\s\S]*)$/);
  if (f && /^the screen couldn't run/.test(f[1])) return { tone: "warn", head: "The safety check couldn't run", why: `${tidy(f[1])}. Read it yourself before approving.` };
  if (f && /too long to screen|can't be screened/.test(f[1])) return { tone: "warn", head: "Too big for the safety check", why: `${tidy(f[1])}. Read it yourself before approving.` };
  if (f) return { tone: "flag", head: "The safety check flagged it", why: tidy(f[1]) };
  if (/wait for your approval$/.test(s)) return { tone: "info", head: "You approve everything that arrives here", why: "This machine holds every incoming handoff and board message for you. It hasn't been through the safety check." };
  const deep = s.match(/^it's (\d+) handoffs deep; past (\d+)/);
  if (deep) return { tone: "info", head: "A long chain of handoffs", why: `It's ${deep[1]} handoffs away from the person who started it. Past ${deep[2]}, you decide.` };
  return { tone: "info", head: "Waiting for you", why: s ? tidy(s) : "It's held until you approve it." };
}

// A chat address as people know it: its title, board name and machine.
export function party(addr, name) {
  const info = chatInfo(addr);
  const n = name ?? info?.name ?? null;
  const machine = String(addr ?? "").includes("/") ? addr.split("/")[0] : null;
  return { title: info?.title ?? (n ? `@${n}` : machine ?? addr ?? "?"), sub: [info?.title && n && `@${n}`, machine].filter(Boolean).join(" · "), addr };
}

export const toneColor = (tone, t) => (tone === "flag" ? t.blocked : tone === "warn" ? t.working : t.accent);

// A handoff held on its way in: everything it would start with, so the decision is made on the full text.
export function handoffCard(h, t, view) {
  const r = heldReason(h.state?.held);
  const tone = toneColor(r.tone, t);
  const board = Boolean(h.board);
  const from = party(h.from, h.by), to = party(h.to, board ? null : h.name);
  const side = (id, label, p) => v_flex().id(id).flex_1().min_w(0).gap(1).px(12).py(9).rounded(8).bg(t.raised).tooltip(p.addr ?? "")
    .child(div().text_size(11).text_color(t.dim).child(label))
    .child(div().truncate().text_size(13.5).font_semibold().text_color(t.foreground).child(p.title))
    .when(Boolean(p.sub), (el) => el.child(div().truncate().text_size(11.5).text_color(t.muted).child(p.sub)));
  const files = (h.files ?? []).map((f) => `${f.name} (${Math.max(1, Math.round(f.size / 1024))} KB)`).join(", ");
  const facts = [
    ["Kind", board ? "board message" : h.kind ?? "once"], ["Project", h.project], ["Branch", h.worktree], ["Base", h.base],
    ["Agent", h.backend ? AGENTS[h.backend] ?? h.backend : null], ["Model", h.model], ["Depth", h.hops ? `${h.hops} handoff${h.hops === 1 ? "" : "s"} deep` : null],
    ["May push", h.push ? "yes, its branch" : null], ["Closes", h.self_close ? "itself when done" : null], ["Files", files || null],
  ].filter(([, v]) => v);
  const body = h.body ?? "";
  const bodyId = `handoff-body-${h.id}`;
  const copyId = `handoff-copy-${h.id}`;
  return v_flex().w_full().min_w(0).px(22).py(6).child(card(t, true).min_w(0).gap(14).p(18)
    .child(div().text_size(16).font_semibold().child(board ? "Let this board message through?" : "Start this handoff?"))
    .child(h_flex().gap(12).items_start().px(14).py(12).rounded(10).bg(tone + "1a").border_1().border_color(tone + "59")
      .child(div().flex_none().mt(1).size(20).rounded(10).bg(tone).flex().items_center().justify_center().text_size(12).font_bold().text_color(t.background).child(r.tone === "info" ? "i" : "!"))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(div().text_size(13.5).font_semibold().text_color(tone).child(r.head))
        .child(div().text_size(13).text_color(t.foreground).child(r.why))))
    .child(h_flex().gap(8).items_center().min_w(0)
      .child(side(`handoff-from-${h.id}`, "From", from))
      .child(div().flex_none().text_size(16).text_color(t.dim).child("→"))
      .child(side(`handoff-to-${h.id}`, "To", to)))
    .when(Boolean(h.title), (el) => el.child(v_flex().gap(2).child(div().text_size(11).text_color(t.dim).child("Title")).child(div().text_size(13.5).child(h.title))))
    .child(h_flex().flex_wrap().gap(6).children(facts.map(([k, v]) => h_flex().gap(5).px(8).py(3).rounded(6).border_1().border_color(t.border).text_size(12)
      .child(div().text_color(t.dim).child(k)).child(div().text_color(t.foreground).child(String(v))))))
    .child(v_flex().min_w(0).rounded(8).border_1().border_color(t.border).overflow_hidden()
      .child(h_flex().px(12).py(7).gap(8).items_center().bg(t.raised).border_b_1().border_color(t.border).text_size(12)
        .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(`The exact text the chat will get · ${body.length} characters, ${body.split("\n").length} lines`))
        .child(div().id(copyId).flex_none().cursor_pointer().text_color(t.dim).hover((s) => s.text_color(t.foreground))
          .on_click((_e, cx) => view.copyText(copyId, body, cx)).child(view.copied === copyId ? "Copied" : "Copy")))
      // With max_h, overflow_y_scrollbar measures its content as its own height and never scrolls.
      .child(div().relative().min_w(0)
        .child(div().id(bodyId).max_h(460).min_w(0).overflow_y_scroll().px(14).py(12).bg(t.background)
          .text_size(12.5).font_family(view.mono).child(body || "(empty)"))
        .child(Scrollbar.vertical(bodyId).absolute().inset_0())))
    .child(h_flex().gap(8).items_center()
      .child(button(`approve-${h.id}`, board ? "Let it through" : "Approve and start", t, "primary", (_e, cx) => view.decide(h, true, cx)))
      .child(button(`reject-${h.id}`, "Reject", t, "danger", (_e, cx) => view.decide(h, false, cx)))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim)
        .child(board ? `Delivers it to ${to.title}.` : `Starts a chat on ${String(h.to ?? "").split("/")[0] || "this machine"} with this text.`))));
}
