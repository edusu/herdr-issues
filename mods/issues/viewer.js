import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, TextView, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { exec, hc, theme, openOverlay, closeOverlay, notify, setShared, window, agents, knownAgents, home, run, layout } from "herdr";
import * as fs from "fs/promises";
import { icons, icon, avatarPath, loadAvatar } from "./icons.js";
import { blocks, picture, failed, loadPicture, blocked, allow } from "./pictures.js";
import { opener, host, closeLabel, brief, sendArgs, asText, branchName, branchError, worktreePath, issueNumber, prPanel, TEXT, SIZE } from "./pure.js";

export const FIELDS = "number,title,body,author,state,stateReason,labels,assignees,createdAt,updatedAt,comments,url";
const DETAIL = `${FIELDS},milestone,closedByPullRequestsReferences,reactionGroups`;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISSUE_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/(\d+)(?:[/?#].*)?$/;
// GitHub's own state colors, the same in every theme so they read as GitHub's.
const GITHUB = { open: "#238636", done: "#8957e5", skipped: "#6e7681", link: "#4493f8" };
const EMOJI = {
  "+1": "👍", "-1": "👎", laugh: "😄", hooray: "🎉", confused: "😕", heart: "❤️", rocket: "🚀", eyes: "👀",
  THUMBS_UP: "👍", THUMBS_DOWN: "👎", LAUGH: "😄", HOORAY: "🎉", CONFUSED: "😕", HEART: "❤️", ROCKET: "🚀", EYES: "👀",
};
const ROLES = { OWNER: "Owner", MEMBER: "Member", COLLABORATOR: "Collaborator", CONTRIBUTOR: "Contributor" };

// As GitHub says it: "3h ago" this month, "on Sep 21" before that.
export function ago(iso) {
  const s = (Date.now() - Date.parse(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  const d = new Date(iso), year = d.getFullYear() === new Date().getFullYear() ? "" : `, ${d.getFullYear()}`;
  return `on ${MONTHS[d.getMonth()]} ${d.getDate()}${year}`;
}

export function openUrl(url) {
  const [program, args] = opener(window()?.platform, url);
  exec(program, args).catch(() => null);
}

// Branch PR opens what shared("branch-pr.open") names once its panel shows it.
function showBranchPR(repo, number) {
  const at = prPanel(layout());
  if (!at) return false;
  for (const id of at.hidden) run("layout.show", { id });
  run("layout.select", { stack: at.stack, child: at.child });
  setShared("branch-pr.open", { repo, number, at: Date.now() });
  return true;
}

// #123 and owner/repo#123 outside code become links, as on GitHub.
function linkify(markdown, repo) {
  return markdown.split(/(```[\s\S]*?```|`[^`\n]*`)/).map((part, n) => n % 2 ? part
    : part.replace(/(^|[\s(])(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/g, (_m, pre, other, number) =>
      `${pre}[${other ?? ""}#${number}](https://github.com/${other ?? repo}/issues/${number})`)).join("");
}

// The Write and Preview tabs and the pane under them, for the comment box and the new-issue dialog.
// `box` holds `tab`, `repo` and `link`; `state` is the textarea's.
function writePreview(box, state, id, t) {
  const tab = (name, label) => div().id(`${id}-tab-${name}`).h(SIZE.button).px(14).flex().items_center().rounded_t(6).text_size(TEXT.body).cursor_pointer()
    .when(box.tab === name, (e) => e.bg(t.background).border_1().border_b(0).border_color(t.border).text_color(t.foreground))
    .when(box.tab !== name, (e) => e.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
    .on_click((_e, cx) => { box.tab = name; cx.notify(); }).child(label);
  return [h_flex().px(8).pt(8).gap(4).items_end().bg(t.raised).border_b(1).border_color(t.border).child(tab("write", "Write")).child(tab("preview", "Preview")),
    box.tab === "write"
      ? div().id(`${id}-reply`).px(12).py(10).bg(t.background).cursor_text().child(Textarea.new(state).w_full().text_size(TEXT.large).text_color(t.foreground))
      : div().px(16).py(14).min_h(110).bg(t.background).text_size(TEXT.large).child(state.value().trim()
        ? TextView.markdown(`${id}-preview`, linkify(state.value(), box.repo)).on_link_click((url, cx) => box.link(url, cx))
        : div().text_color(t.muted).child("Nothing to preview"))];
}

// gh says app/name for apps, the REST API name[bot]; GitHub shows the name with a bot badge.
const login = (user) => user?.login ?? "ghost";
const shown = (name) => name.replace(/^app\//, "").replace(/\[bot\]$/, "");
const bot = (name) => /^app\/|\[bot\]$/.test(name);

function reactions(r) {
  if (Array.isArray(r)) return r.filter((g) => g.users?.totalCount > 0 && EMOJI[g.content]).map((g) => ({ emoji: EMOJI[g.content], count: g.users.totalCount }));
  return Object.entries(r ?? {}).filter(([k, n]) => EMOJI[k] && n > 0).map(([k, n]) => ({ emoji: EMOJI[k], count: n }));
}

// The REST timeline as GitHub draws it: comments, and the events between them
// (a burst of label changes by one person is one line).
function timeline(raw) {
  const items = [];
  for (const e of raw) {
    const who = e.actor ?? e.user, base = { login: login(who), avatar: who?.avatar_url, at: e.created_at };
    switch (e.event) {
      case "commented":
        items.push({ ...base, kind: "comment", body: e.body, role: e.author_association, reactions: reactions(e.reactions), url: e.html_url });
        break;
      case "labeled": case "unlabeled": {
        const last = items.at(-1), added = e.event === "labeled";
        if (last?.kind === "labels" && last.login === base.login && Date.parse(base.at) - Date.parse(last.at) < 60000) (added ? last.added : last.removed).push(e.label);
        else items.push({ ...base, kind: "labels", added: added ? [e.label] : [], removed: added ? [] : [e.label] });
        break;
      }
      case "assigned": case "unassigned":
        items.push({ ...base, kind: "assign", added: e.event === "assigned", who: login(e.assignee) });
        break;
      case "closed": items.push({ ...base, kind: "closed", reason: e.state_reason }); break;
      case "reopened": items.push({ ...base, kind: "reopened" }); break;
      case "renamed": items.push({ ...base, kind: "renamed", from: e.rename?.from, to: e.rename?.to }); break;
      case "milestoned": case "demilestoned":
        items.push({ ...base, kind: "milestone", added: e.event === "milestoned", title: e.milestone?.title });
        break;
      case "cross-referenced": {
        const s = e.source?.issue;
        if (s) items.push({ ...base, kind: "mention", number: s.number, title: s.title, state: s.state, pr: Boolean(s.pull_request),
          merged: Boolean(s.pull_request?.merged_at), repo: s.repository?.full_name, url: s.html_url });
        break;
      }
      case "referenced": {
        const repo = /repos\/([^/]+\/[^/]+)\/commits/.exec(e.commit_url ?? "")?.[1];
        if (e.commit_id && repo) items.push({ ...base, kind: "commit", sha: e.commit_id, url: `https://github.com/${repo}/commit/${e.commit_id}` });
        break;
      }
    }
  }
  return items;
}

// The agent running in a terminal, if any. Only an agent: anything else would run the message as shell input.
export const agentOf = (terminal) => (terminal && agents().find((a) => a.address === terminal)) || null;
export const agentName = (a) => a.tab_name || a.title || a.address;
const NO_AGENT = "No agent in the focused terminal";

// The overlay that previews a message and sends it to a terminal's agent on Send: `{ terminal, message }`.
export const sendToAgent = (send) => openOverlay({ mod: "issues", kind: "dialog", modal: true, width: 560, height: 420, props: { send } });
export const showIssue = (issue) => openOverlay({ mod: "issues", kind: "dialog", width: 0.86, height: 0.9, props: { issue } });
const startAgent = (start) => openOverlay({ mod: "issues", kind: "dialog", modal: true, width: 560, height: 540, props: { start } });

// GitHub's Copy link, with the reference and number beside it: a popup of the panel's mod. With a
// terminal (null: none followed yet), it also offers Send to agent.
export function copyMenu({ repo, number, title, url, terminal }, at) {
  url ??= `https://github.com/${repo}/issues/${number}`;
  const send = terminal === undefined ? null : { terminal, message: brief({ number, title, url }, repo) };
  openOverlay({ mod: "issues", kind: "popup", width: SIZE.copyMenuWidth, height: send ? SIZE.copyMenuSendHeight : SIZE.copyMenuHeight, ...(at ? { at } : {}),
    props: { copyMenu: { url, ref: `${repo}#${number}`, number: `#${number}`, title: title ? `#${number} ${title}` : null, send } } });
}

// A label as GitHub tints it: its color faint behind, its color as text unless too dark to read.
export function labelChip(l, t) {
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(l.color.slice(i, i + 2), 16));
  const light = (0.299 * r + 0.587 * g + 0.114 * b) / 255 > 0.35;
  return div().h(SIZE.chip).px(7).flex_none().flex().items_center().rounded(SIZE.chip / 2).border_1().border_color(`#${l.color}66`).bg(`#${l.color}2e`)
    .text_size(TEXT.small).font_semibold().text_color(light ? `#${l.color}` : t.foreground).child(l.name);
}

// One issue in a dialog: { repo, number, on, data?, me?, terminal, folder, root } from the panel. With
// data (the panel's cached copy) it shows at once; the full issue and its
// timeline load behind it. Links to other issues and pull requests open here
// too, with Back to return.
export class Viewer {
  constructor({ repo, number, on, data, me, terminal, folder, root }, overlay, cx) {
    this.repo = repo; this.number = number; this.on = on; this.me = me; this.terminal = terminal; this.overlay = overlay; this.folder = folder; this.root = root;
    this.history = []; this.cache = {}; this.timelines = {}; this.labels = {}; this.tab = "write";
    if (data) this.cache[`${repo}#${number}`] = data;
    this.reply = TextareaState.new({ placeholder: "Use Markdown to format your comment" });
    this.reply.set_auto_grow(4, 14);
    this.reply.on("change", (_e, cx) => { const has = Boolean(this.reply.value().trim()); if (has !== this.replying) { this.replying = has; cx.notify(); } });
    this.reply.on("submit", (e, cx) => { if (e.secondary) this.comment(cx); });
    cx.spawn(async (cx) => { await icons(); this.icons = true; cx.notify(); });
    this.load(cx);
  }

  id() { return `${this.repo}#${this.number}`; }

  load(cx) {
    const repo = this.repo, number = this.number, id = this.id(), current = () => this.id() === id;
    this.issue = this.cache[id] ?? null; this.error = null; this.loading = true;
    const gh = async (args) => {
      const r = await exec("gh", args, { on: this.on });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      return JSON.parse(r.stdout);
    };
    cx.spawn(async (cx) => {
      try {
        const [issue, pages] = await Promise.all([
          gh(["issue", "view", String(number), "-R", repo, "--json", DETAIL]),
          gh(["api", "--paginate", "--slurp", `repos/${repo}/issues/${number}/timeline?per_page=100`]).catch(() => null),
        ]);
        this.cache[id] = issue;
        if (pages) this.timelines[id] = timeline(pages.flat());
        if (current()) this.issue = issue;
      } catch (e) { if (current()) this.error = String(e?.message ?? e); }
      finally { if (current()) { this.loading = false; cx.notify(); } }
    });
  }

  go(repo, number, cx) {
    if (repo === this.repo && number === this.number) return;
    this.history.push({ repo: this.repo, number: this.number });
    this.repo = repo; this.number = number; this.editing = false; this.closeMenu = false; this.arming = null;
    this.load(cx); cx.notify();
  }

  back(cx) {
    const prev = this.history.pop();
    if (!prev) return;
    this.repo = prev.repo; this.number = prev.number; this.editing = false; this.closeMenu = false; this.arming = null;
    this.load(cx); cx.notify();
  }

  // Anyone can write an issue, so its links open only when they're web links:
  // a local path or a \\server path would start a program on Windows and macOS.
  link(url, cx) {
    const m = ISSUE_URL.exec(url);
    if (m?.[2] === "pull" && m[1].toLowerCase() === this.repo.toLowerCase() && showBranchPR(m[1], Number(m[3]))) closeOverlay(this.overlay);
    else if (m) this.go(m[1], Number(m[3]), cx); else if (/^https?:\/\//i.test(url)) openUrl(url);
  }

  // Runs `gh issue <args>` on this issue, then reloads it and tells the panel.
  change(label, args, cx, after) {
    if (this.busy) return;
    const repo = this.repo, number = this.number, id = this.id();
    this.busy = label; this.error = null; this.closeMenu = false; this.arming = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["issue", args[0], String(number), "-R", repo, ...args.slice(1)], { on: this.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        after?.();
      } catch (e) { this.error = String(e?.message ?? e); }
      finally {
        this.busy = null;
        setShared("issues.changed", { repo, number, on: this.on, at: Date.now() });
        if (this.id() === id) this.load(cx);
        cx.notify();
      }
    });
    cx.notify();
  }

  cleared() { this.reply.set_value(""); this.replying = false; this.tab = "write"; }

  comment(cx) {
    const body = this.reply.value().trim();
    if (body) this.change("Commenting", ["comment", "--body", body], cx, () => this.cleared());
  }

  // Closing is public to everyone on the repository, so the first click only arms it.
  arm(reason, cx) { this.arming = reason; this.closeMenu = false; cx.notify(); }

  // Closing or reopening takes what's in the comment box along, as on GitHub.
  setState(close, reason, cx) {
    const body = this.reply.value().trim(), args = close ? ["close", "--reason", reason] : ["reopen"];
    if (body) args.push("--comment", body);
    this.change(close ? "Closing" : "Reopening", args, cx, () => this.cleared());
  }

  // Shows the change at once; the reload after gh confirms it.
  toggleLabel(l, cx) {
    const has = this.issue.labels.some((x) => x.name === l.name);
    this.issue.labels = has ? this.issue.labels.filter((x) => x.name !== l.name) : [...this.issue.labels, l];
    this.change("Saving labels", ["edit", has ? "--remove-label" : "--add-label", l.name], cx);
  }

  editLabels(cx) {
    this.editing = !this.editing;
    const repo = this.repo;
    if (this.editing && !this.labels[repo]) cx.spawn(async (cx) => {
      const r = await exec("gh", ["label", "list", "-R", repo, "--limit", "200", "--json", "name,color,description"], { on: this.on }).catch(() => null);
      this.labels[repo] = r?.code === 0 ? JSON.parse(r.stdout).sort((a, b) => a.name.localeCompare(b.name)) : [];
      cx.notify();
    });
    cx.notify();
  }

  // ---- drawing ----

  pic(name, url, size, t, cx) {
    const loading = loadAvatar(name, url);
    if (loading) cx.spawn(async (cx) => { if (await loading) cx.notify(); });
    const path = avatarPath(name);
    if (path) return image(path).size(size).flex_none().rounded(size / 2);
    const colors = [t.ansi1, t.ansi2, t.ansi3, t.ansi4, t.ansi5, t.ansi6];
    const color = colors[[...name].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % colors.length];
    return div().size(size).flex_none().rounded(size / 2).flex().items_center().justify_center().bg(color + "33")
      .text_size(Math.round(size * 0.5)).font_semibold().text_color(color).child(shown(name).slice(0, 1).toUpperCase());
  }

  glyph(name, size, color) { return div().size(size).flex_none().when(this.icons, (e) => e.child(svg(icon(name)).size(size).text_color(color))); }

  button(id, label, t, onClick, { primary = false, enabled = true, glyph = null, tint = null, hint = null } = {}) {
    const solid = primary && enabled;
    return h_flex().id(id).h(SIZE.button).px(12).gap(6).flex_none().items_center().justify_center().rounded(6).text_size(TEXT.body).font_medium()
      .bg(solid ? GITHUB.open : t.raised).border_1().border_color(solid ? GITHUB.open : t.border).text_color(solid ? "#ffffff" : enabled ? t.foreground : t.dim)
      .when(enabled, (e) => e.cursor_pointer().hover((s) => s.bg(solid ? "#29903b" : t.hover)).on_click(onClick))
      .when(Boolean(hint), (e) => e.tooltip(hint))
      .when(Boolean(glyph), (e) => e.child(this.glyph(glyph, SIZE.glyph, tint ?? (solid ? "#ffffff" : t.muted))))
      .when(label !== "", (e) => e.child(label));
  }

  badge(label, t) {
    return div().h(SIZE.chip).px(7).flex_none().flex().items_center().rounded(SIZE.chip / 2).border_1().border_color(t.border).text_size(TEXT.small).text_color(t.muted).child(label);
  }

  // A comment card: the avatar, who and when on its header bar, roles on the right,
  // then the markdown and its reactions.
  card(key, c, t, cx) {
    const author = login(this.issue.author);
    return v_flex().flex_none().rounded(6).border_1().border_color(t.border).overflow_hidden().bg(t.background)
      .child(h_flex().h(SIZE.cardHeader).px(12).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border).text_size(TEXT.body)
        .child(this.pic(c.login, c.avatar, SIZE.avatar, t, cx))
        .child(div().font_semibold().text_color(t.foreground).child(shown(c.login)))
        .when(bot(c.login), (e) => e.child(this.badge("bot", t)))
        .child(div().text_color(t.muted).child(c.first ? `opened ${ago(c.at)}` : ago(c.at)))
        .child(div().flex_1())
        .when(!c.first && c.login === author, (e) => e.child(this.badge("Author", t)))
        .when(!c.first && Boolean(ROLES[c.role]), (e) => e.child(this.badge(ROLES[c.role], t))))
      .child(div().px(16).py(14).text_size(TEXT.large).child(c.body?.trim()
        ? this.markdown(key, c.body, t, cx)
        : div().text_color(t.muted).italic().child("No description provided.")))
      .when(c.reactions?.length > 0, (e) => e.child(h_flex().px(16).pb(14).gap(6).flex_wrap()
        .children(c.reactions.map((r) => h_flex().h(SIZE.control).px(8).gap(5).items_center().rounded(SIZE.control / 2).border_1().border_color(t.border).bg(t.raised)
          .text_size(TEXT.small).text_color(t.muted).child(div().text_size(TEXT.large).child(r.emoji)).child(String(r.count))))));
  }

  // Markdown with its images drawn in between the text.
  markdown(key, body, t, cx) {
    const parts = blocks(body);
    return v_flex().gap(12).children(parts.map((b, n) => b.image ? this.picture(`${key}-${n}`, b, t, cx)
      : TextView.markdown(`${key}-${n}`, linkify(b.text, this.repo)).selectable(true).on_link_click((url, cx) => this.link(url, cx))));
  }

  // As GitHub sizes one: its width attribute, else its own, never wider than the column.
  picture(key, b, t, cx) {
    if (blocked(b.image)) return div().id(key).h(SIZE.notice).w_full().flex_none().rounded(6).border_1().border_color(t.border).bg(t.raised)
      .flex().items_center().justify_center().px(12).text_size(TEXT.small).text_color(t.muted).truncate().cursor_pointer().hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => { allow(b.image); cx.notify(); }).child(`Load image from ${host(b.image)}${b.alt ? ` (${b.alt})` : ""}`);
    const loading = loadPicture(b.image);
    if (loading) cx.spawn(async (cx) => { await loading; cx.notify(); });
    const p = picture(b.image);
    if (!p) return div().h(failed(b.image) ? 36 : 120).w_full().flex_none().rounded(6).border_1().border_color(t.border).bg(t.raised)
      .flex().items_center().justify_center().px(12).text_size(TEXT.small).text_color(t.muted).truncate()
      .child(failed(b.image) ? `Image could not be loaded${b.alt ? `: ${b.alt}` : ""}` : "Loading image…");
    const room = Math.max(240, (this.width ?? 1100) - 380), w = Math.min(b.width ?? p.width, room), h = Math.round(p.height * w / p.width);
    return div().id(key).flex_none().cursor_pointer().on_click(() => openUrl(p.file)).child(image(p.path).w(w).h(h).rounded(6));
  }

  // An event on the timeline: a round icon on the line, then who did what, when.
  event(key, e, t, cx) {
    const strong = (text) => div().font_semibold().text_color(t.foreground).child(text);
    const muted = (text) => div().child(text);
    const [glyph, fill] = e.kind === "closed" ? [e.reason === "not_planned" ? "skipped" : "done", e.reason === "not_planned" ? GITHUB.skipped : GITHUB.done]
      : e.kind === "reopened" ? ["issue", GITHUB.open]
      : [{ labels: "tag", assign: "user", renamed: "pencil", milestone: "milestone", mention: "link", commit: "commit" }[e.kind], null];
    const parts = [];
    switch (e.kind) {
      case "labels":
        if (e.added.length) parts.push(muted("added"), ...e.added.map((l) => labelChip(l, t)));
        if (e.added.length && e.removed.length) parts.push(muted("and"));
        if (e.removed.length) parts.push(muted("removed"), ...e.removed.map((l) => labelChip(l, t)));
        parts.push(muted(e.added.length + e.removed.length === 1 ? "label" : "labels"));
        break;
      case "assign":
        parts.push(...(e.who === e.login ? [muted(e.added ? "self-assigned this" : "removed their assignment")] : [muted(e.added ? "assigned" : "unassigned"), strong(shown(e.who))]));
        break;
      case "closed": parts.push(muted(`closed this as ${e.reason === "not_planned" ? "not planned" : "completed"}`)); break;
      case "reopened": parts.push(muted("reopened this")); break;
      case "renamed": parts.push(muted("changed the title"), div().line_through().child(e.from ?? ""), strong(e.to ?? "")); break;
      case "milestone": parts.push(muted(e.added ? "added this to the" : "removed this from the"), strong(e.title ?? ""), muted("milestone")); break;
      case "mention": parts.push(muted("mentioned this")); break;
      case "commit": parts.push(muted("added a commit that references this issue")); break;
    }
    const color = e.state === "OPEN" || e.state === "open" ? GITHUB.open : e.merged || e.state === "closed" ? GITHUB.done : t.muted;
    return v_flex().flex_none().gap(6)
      .child(h_flex().pl(6).gap(10).items_center()
        .child(div().size(SIZE.dot).flex_none().rounded(SIZE.dot / 2).flex().items_center().justify_center().bg(fill ?? t.raised).border_1().border_color(fill ?? t.border)
          .child(this.glyph(glyph, SIZE.glyph, fill ? "#ffffff" : t.muted)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center().flex_wrap().text_size(TEXT.body).text_color(t.muted)
          .child(this.pic(e.login, e.avatar, SIZE.avatarSmall, t, cx)).child(strong(shown(e.login))).children(parts)
          .child(div().underline().child(ago(e.at)))))
      .when(e.kind === "mention", (el) => el.child(h_flex().id(key).ml(16 + SIZE.dot).gap(8).items_start().cursor_pointer().text_size(TEXT.body)
        .on_click((_ev, cx) => this.link(e.url, cx))
        .child(this.glyph(e.pr ? "pull" : "issue", SIZE.glyphLarge, color))
        .child(div().flex_1().min_w(0).child(h_flex().gap(6).flex_wrap()
          .child(div().font_semibold().text_color(t.foreground).hover((s) => s.text_color(GITHUB.link)).child(e.title ?? ""))
          .child(div().text_color(t.muted).child(`${e.repo === this.repo ? "" : e.repo}#${e.number}`))))))
      .when(e.kind === "commit", (el) => el.child(h_flex().id(key).ml(16 + SIZE.dot).gap(8).items_center().cursor_pointer().text_size(TEXT.small)
        .on_click(() => openUrl(e.url))
        .child(div().px(6).py(1).rounded(5).bg(t.raised).border_1().border_color(t.border).text_color(t.muted).hover((s) => s.text_color(GITHUB.link))
          .child(e.sha.slice(0, 7)))));
  }

  joint(t) { return div().flex_none().ml(5 + SIZE.dot / 2).w(2).h(16).bg(t.border); }

  thread(i, t, cx) {
    const items = this.timelines[this.id()]
      ?? i.comments.map((c) => ({ kind: "comment", login: login(c.author), at: c.createdAt, body: c.body, role: c.authorAssociation, reactions: reactions(c.reactionGroups) }));
    const first = { kind: "comment", first: true, login: login(i.author), at: i.createdAt, body: i.body, reactions: reactions(i.reactionGroups) };
    return [this.card("issue-body", first, t, cx), ...items.flatMap((e, n) => [this.joint(t),
      e.kind === "comment" ? this.card(`issue-comment-${n}`, e, t, cx) : this.event(`issue-event-${n}`, e, t, cx)])];
  }

  composer(i, t, cx) {
    const open = i.state === "OPEN", busy = Boolean(this.busy), text = Boolean(this.replying), arming = open ? this.arming : null;
    return v_flex().flex_none().gap(10)
      .child(div().text_size(TEXT.heading).font_semibold().child("Add a comment"))
      .child(v_flex().rounded(6).border_1().border_color(t.border).overflow_hidden()
        .children(writePreview(this, this.reply, "issue", t))
        .child(h_flex().px(12).py(10).gap(8).items_center().bg(t.background).border_t(1).border_color(t.border)
          .child(div().flex_1().text_size(TEXT.small).text_color(t.muted).child(arming ? "" : "Markdown is supported · Ctrl+Enter comments"))
          .child(open && arming
            ? h_flex().gap(8).items_center()
              .child(div().text_size(TEXT.body).font_semibold().child(closeLabel(arming, text)))
              .child(this.button("issue-close-confirm", "Confirm", t, (_e, cx) => this.setState(true, arming, cx), { enabled: !busy, glyph: arming === "completed" ? "done" : "skipped", tint: arming === "completed" ? GITHUB.done : GITHUB.skipped }))
              .child(this.button("issue-close-cancel", "Cancel", t, (_e, cx) => { this.arming = null; cx.notify(); }))
            : open
            ? h_flex().gap(0)
              .child(this.button("issue-close-done", text ? "Close with comment" : "Close issue", t, (_e, cx) => this.arm("completed", cx), { enabled: !busy, glyph: "done", tint: GITHUB.done }))
              .child(this.button("issue-close-more", "▾", t, (_e, cx) => { this.closeMenu = !this.closeMenu; cx.notify(); }, { enabled: !busy }))
            : this.button("issue-reopen", text ? "Reopen with comment" : "Reopen issue", t, (_e, cx) => this.setState(false, null, cx), { enabled: !busy, glyph: "issue", tint: GITHUB.open }))
          .child(this.button("issue-comment", "Comment", t, (_e, cx) => this.comment(cx), { primary: true, enabled: text && !busy })))
        .when(open && Boolean(this.closeMenu), (e) => e.child(v_flex().px(8).py(6).border_t(1).border_color(t.border).bg(t.raised)
          .children([["done", "Close as completed", "Done, closed, fixed, resolved", "completed", GITHUB.done], ["skipped", "Close as not planned", "Won't fix, can't repro, stale", "not planned", GITHUB.skipped]]
            .map(([glyph, title, note, reason, tint]) => h_flex().id(`issue-close-${reason}`).px(8).py(6).gap(10).items_start().rounded(6).cursor_pointer()
              .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.arm(reason, cx))
              .child(div().pt(2).child(this.glyph(glyph, SIZE.glyphLarge, tint)))
              .child(v_flex().child(div().text_size(TEXT.body).font_semibold().child(title)).child(div().text_size(TEXT.small).text_color(t.muted).child(note))))))));
  }

  section(title, t, body, action = null) {
    return v_flex().flex_none().gap(8).py(14).border_b(1).border_color(t.border)
      .child(h_flex().items_center().text_size(TEXT.small).font_semibold().text_color(t.muted)
        .child(div().flex_1().child(title)).when(Boolean(action), (e) => e.child(action)))
      .child(body);
  }

  sidebar(i, t, cx) {
    const pr = i.url.includes("/pull/"), mine = i.assignees.some((a) => a.login === this.me), all = this.labels[this.repo];
    const none = (text) => div().text_size(TEXT.small).text_color(t.muted).child(text);
    const action = (id, label, onClick) => div().id(id).text_size(TEXT.small).font_normal().text_color(GITHUB.link).cursor_pointer().hover((s) => s.underline()).on_click(onClick).child(label);
    // Everyone who wrote or did something here, in order of appearance, people only.
    const people = new Map();
    for (const [name, url] of [[login(i.author)], ...i.comments.map((c) => [login(c.author)]), ...(this.timelines[this.id()] ?? []).map((e) => [e.login, e.avatar])])
      if (!bot(name)) people.set(name, people.get(name) ?? url ?? null);
    const prs = i.closedByPullRequestsReferences ?? [];
    return v_flex().id("issue-sidebar").w(SIZE.sidebar).flex_none().min_h(0).overflow_y_scrollbar().pl(8).pr(24).pt(6)
      .child(this.section("Assignees", t, i.assignees.length
        ? v_flex().gap(8).children(i.assignees.map((a) => h_flex().gap(8).items_center().text_size(TEXT.body).font_semibold().child(this.pic(a.login, null, SIZE.avatar, t, cx)).child(a.login)))
        : h_flex().gap(4).child(none("No one ·")).when(!pr && Boolean(this.me), (e) => e.child(action("issue-assign", "Assign yourself", (_e, cx) => this.change("Assigning", ["edit", "--add-assignee", "@me"], cx)))),
        !pr && mine ? action("issue-unassign", "Unassign me", (_e, cx) => this.change("Unassigning", ["edit", "--remove-assignee", "@me"], cx)) : null))
      .child(this.section("Labels", t, this.editing
        ? (!all ? none("Loading labels…") : v_flex().gap(1).children(all.map((l) => {
          const on = i.labels.some((x) => x.name === l.name);
          return h_flex().id(`label-${l.name}`).px(6).py(5).gap(8).items_start().rounded(6).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.toggleLabel(l, cx))
            .child(div().w(SIZE.check).flex_none().text_size(TEXT.small).text_color(GITHUB.link).child(on ? "✓" : ""))
            .child(div().mt(3).size(SIZE.icon).flex_none().rounded(6).bg(`#${l.color}`))
            .child(v_flex().flex_1().min_w(0).child(div().text_size(TEXT.body).font_semibold().child(l.name))
              .when(Boolean(l.description), (e) => e.child(div().text_size(TEXT.small).text_color(t.muted).truncate().child(l.description))));
        })))
        : i.labels.length ? h_flex().gap(4).flex_wrap().children(i.labels.map((l) => labelChip(l, t))) : none("No labels"),
        pr ? null : action("issue-labels-edit", this.editing ? "Done" : "Edit", (_e, cx) => this.editLabels(cx))))
      .child(this.section("Milestone", t, i.milestone?.title
        ? h_flex().gap(6).items_center().text_size(TEXT.body).font_semibold().child(this.glyph("milestone", SIZE.glyph, t.muted)).child(i.milestone.title)
        : none("No milestone")))
      .child(this.section("Development", t, prs.length
        ? v_flex().gap(8).children(prs.map((p) => h_flex().id(`issue-pr-${p.number}`).gap(8).items_start().cursor_pointer().text_size(TEXT.body)
          .on_click((_e, cx) => this.link(p.url, cx))
          .child(div().pt(1).child(this.glyph("pull", SIZE.glyph, GITHUB.done)))
          .child(v_flex().child(div().font_semibold().hover((s) => s.text_color(GITHUB.link)).child(`#${p.number}`))
            .child(div().text_size(TEXT.small).text_color(t.muted).child(`${p.repository?.owner?.login}/${p.repository?.name}`)))))
        : none("No branches or pull requests")))
      .child(this.section("Participants", t, h_flex().gap(4).flex_wrap().children([...people].slice(0, 18).map(([name, url]) => this.pic(name, url, SIZE.avatarLarge, t, cx)))));
  }

  render(cx) {
    const t = theme(), i = this.issue, back = (_e, cx) => this.back(cx);
    const bar = h_flex().h(SIZE.button).gap(8).items_center()
      .when(this.history.length > 0, (e) => e.child(this.button("issue-back", "Back", t, back, { glyph: "back" })))
      .child(div().text_size(TEXT.body).text_color(t.muted).child(i?.url.includes("/pull/") ? `${this.repo} · pull request` : this.repo))
      .child(div().flex_1().min_w(0).text_size(TEXT.small).text_color(t.ansi1).truncate().child(i && this.error ? this.error : ""))
      .when(this.loading || Boolean(this.busy), (e) => e.child(h_flex().gap(6).items_center().text_size(TEXT.small).text_color(t.muted)
        .child(svg("mods/workspace-chrome/spinner.svg").size(SIZE.icon).text_color(t.working).spin(900)).child(this.busy ?? "Refreshing")))
      .when(Boolean(i) && !this.loading && !this.busy, (e) => e.child(this.button("issue-refresh", "Refresh", t, (_e, cx) => { this.load(cx); cx.notify(); }, { glyph: "refresh" })))
      .when(Boolean(i), (e) => e.child(this.button("issue-copy", "Copy", t, () => copyMenu({ repo: this.repo, number: i.number, title: i.title, url: i.url }), { glyph: "copy" })))
      .when(Boolean(i), (e) => e.child(this.button("issue-send", "Send to agent", t, () => sendToAgent({ terminal: this.terminal, message: brief(i, this.repo) }),
        { enabled: Boolean(agentOf(this.terminal)), hint: agentOf(this.terminal) ? null : NO_AGENT })))
      .when(Boolean(i), (e) => e.child(this.button("issue-start", "Start agent", t,
        () => startAgent({ repo: this.repo, folder: this.folder, root: this.root, number: i.number, title: i.title, message: brief(i, this.repo) }),
        { enabled: !this.on && Boolean(this.folder), hint: this.on ? "Not available on a remote machine" : this.folder ? null : "No folder to make the worktree from" })))
      .when(Boolean(i), (e) => e.child(this.button("issue-github", "Open on GitHub", t, () => openUrl(i.url), { glyph: "external" })))
      .child(this.button("issue-close", "", t, () => closeOverlay(this.overlay), { glyph: "close" }));
    if (!i) return v_flex().id("issue").size_full().bg(t.background).text_color(t.foreground).text_size(TEXT.large).px(32).pt(16).gap(20)
      .on_mouse_down("back", back)
      .child(bar)
      .child(this.loading ? div().text_color(t.muted).child(`Loading #${this.number}…`) : div().text_color(t.ansi1).child(this.error ?? ""));

    const pr = i.url.includes("/pull/");
    const [state, color, glyph] = i.state === "OPEN" ? ["Open", GITHUB.open, "issue"] : i.state === "MERGED" ? ["Merged", GITHUB.done, "pull"]
      : i.stateReason === "NOT_PLANNED" ? ["Closed", GITHUB.skipped, "skipped"] : ["Closed", GITHUB.done, "done"];
    return v_flex().id("issue").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(TEXT.large)
      .on_mouse_down("back", back)
      .on_size_change((size, cx) => { if (size.width !== this.width) { this.width = size.width; cx.notify(); } })
      .child(v_flex().flex_none().px(32).pt(14).pb(18).gap(14).border_b(1).border_color(t.border)
        .child(bar)
        // Word by word, so the title wraps like text with the number after its last word.
        .child(h_flex().flex_wrap().gap_x(8).text_size(TEXT.title).children(i.title.split(/\s+/).filter(Boolean).map((w) => div().child(w)))
          .child(div().text_color(t.muted).child(`#${i.number}`)))
        .child(h_flex().gap(8).items_center().flex_wrap()
          .child(h_flex().h(SIZE.button).px(12).gap(6).items_center().rounded(SIZE.button / 2).bg(color).text_color("#ffffff").text_size(TEXT.large).font_semibold()
            .child(this.glyph(glyph, SIZE.glyphLarge, "#ffffff")).child(state))
          .children((i.closedByPullRequestsReferences ?? []).map((p) => h_flex().id(`issue-pill-${p.number}`).h(SIZE.button).px(12).gap(6).items_center().rounded(SIZE.button / 2)
            .border_1().border_color(t.border).text_size(TEXT.body).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.link(p.url, cx)).child(this.glyph("pull", SIZE.glyph, GITHUB.done)).child(`#${p.number}`)))
          .when(pr, (e) => e.child(div().text_size(TEXT.body).text_color(t.muted).child("Pull request")))))
      .child(h_flex().flex_1().min_h(0).items_start()
        .child(v_flex().id(`issue-thread-${this.id()}`).flex_1().min_w(0).h_full().overflow_y_scrollbar().pl(32).pr(24).py(20)
          .children(this.thread(i, t, cx))
          .when(!pr, (e) => e.child(div().flex_none().h(28)).child(this.composer(i, t, cx)))
          .child(div().flex_none().h(24)))
        .child(this.sidebar(i, t, cx)));
  }
}

// The message to an agent, editable; nothing is typed into the terminal before Send. Props `send`: { terminal, message }.
export class Sender {
  button(...args) { return Viewer.prototype.button.apply(this, args); }

  constructor({ terminal, message }, overlay) {
    this.terminal = terminal; this.overlay = overlay; this.has = Boolean(message.trim());
    this.text = TextareaState.new({ value: message });
    this.text.set_auto_grow(8, 14);
    this.text.on("change", (_e, cx) => { const has = Boolean(this.text.value().trim()); if (has !== this.has) { this.has = has; cx.notify(); } });
    this.text.on("submit", (e, cx) => { if (e.secondary) this.send(cx); });
  }

  send(cx) {
    const agent = agentOf(this.terminal), message = this.text.value().trim();
    if (this.busy || !message) return;
    if (!agent) { this.error = NO_AGENT; cx.notify(); return; }
    this.busy = true; this.error = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(sendArgs(this.terminal, message));
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "hc send failed");
        notify({ title: "Sent", body: `To ${agentName(agent)}`, level: "success", timeout: 2500 });
        closeOverlay(this.overlay);
      } catch (e) { this.error = String(e?.message ?? e); }
      finally { this.busy = false; cx.notify(); }
    });
  }

  render() {
    const t = theme(), agent = agentOf(this.terminal), ready = Boolean(agent) && this.has && !this.busy;
    return v_flex().id("send").size_full().min_h(0).p(20).gap(12).bg(t.background).text_color(t.foreground).text_size(TEXT.body)
      .child(div().text_size(TEXT.heading).font_semibold().child("Send to agent"))
      .child(div().text_color(agent ? t.muted : t.ansi1).child(agent ? `To ${agentName(agent)} · nothing is sent until you press Send` : NO_AGENT))
      .child(div().id("send-message").flex_1().min_h(0).overflow_y_scrollbar().px(12).py(10).rounded(6).border_1().border_color(t.border).cursor_text()
        .child(Textarea.new(this.text).w_full().text_size(TEXT.body).text_color(t.foreground)))
      .child(div().text_size(TEXT.small).text_color(t.ansi1).child(this.error ?? ""))
      .child(h_flex().gap(8).items_center().justify_end()
        .child(this.button("send-cancel", "Cancel", t, () => closeOverlay(this.overlay)))
        .child(this.button("send-confirm", this.busy ? "Sending…" : "Send", t, (_e, cx) => this.send(cx), { primary: true, enabled: ready })));
  }
}

// A new issue: title and Markdown body (Write and Preview, as the comment box has). Props `create`:
// { repo, on, me, terminal, folder, root }. Labels and assignees are edited afterwards, in the issue's dialog.
export class Creator extends Sender {
  constructor({ repo, on, ...rest }, overlay) {
    super({ terminal: null, message: "" }, overlay);
    this.repo = repo; this.on = on; this.rest = rest; this.tab = "write";
    this.title = InputState.new({ placeholder: "Title" });
    this.title.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    this.title.on("submit", (_e, cx) => this.send(cx));
  }

  link(url) { if (/^https?:\/\//i.test(url)) openUrl(url); }

  // On failure the dialog stays as it is, with gh's message.
  send(cx) {
    const title = this.title.value().trim(), body = this.text.value().trim();
    if (this.busy) return;
    if (!title) { this.error = "Enter a title."; cx.notify(); return; }
    this.busy = true; this.error = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await exec("gh", ["issue", "create", "-R", this.repo, "--title", title, "--body", body], { on: this.on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || "gh issue create failed");
        const number = issueNumber(r.stdout);
        closeOverlay(this.overlay);
        if (!number) { notify({ title: "Issue created", body: this.repo, level: "success", timeout: 2500 }); return; }
        setShared("issues.changed", { repo: this.repo, number, on: this.on, at: Date.now() });
        showIssue({ repo: this.repo, number, on: this.on, data: null, ...this.rest });
      } catch (e) { this.error = String(e?.message ?? e); }
      finally { this.busy = false; cx.notify(); }
    });
  }

  render() {
    const t = theme(), ready = Boolean(this.title.value().trim()) && !this.busy;
    return v_flex().id("create").size_full().min_h(0).p(20).gap(10).bg(t.background).text_color(t.foreground).text_size(TEXT.body)
      .child(div().text_size(TEXT.heading).font_semibold().child("New issue"))
      .child(div().text_color(t.muted).child(this.repo))
      .child(div().id("create-title").h(SIZE.button).px(10).flex().items_center().rounded(6).border_1().border_color(t.border).cursor_text()
        .child(Input.new(this.title).h_full().text_size(TEXT.body).text_color(t.foreground)))
      .child(div().id("create-body").flex_1().min_h(0).overflow_y_scrollbar()
        .child(v_flex().rounded(6).border_1().border_color(t.border).overflow_hidden().children(writePreview(this, this.text, "create", t))))
      .child(div().text_size(TEXT.small).text_color(t.ansi1).child(this.error ?? ""))
      .child(h_flex().gap(8).items_center().justify_end()
        .child(this.button("create-cancel", "Cancel", t, () => closeOverlay(this.overlay)))
        .child(this.button("create-confirm", this.busy ? "Creating…" : "Create", t, (_e, cx) => this.send(cx), { primary: true, enabled: ready })));
  }
}

// A new branch in a new worktree, opened with a program and, for an agent, the message as its first
// prompt (Herdr sends it once the agent is up; a terminal is never sent one). Props `start`:
// { repo, folder, root, number, title, message }, `folder` being a checkout of `repo`. Ctrl+Enter starts too.
export class Starter extends Sender {
  constructor({ repo, folder, root, number, title, message }, overlay, cx) {
    super({ terminal: null, message }, overlay);
    this.repo = repo; this.folder = folder; this.root = root; this.launch = "terminal"; this.agents = [];
    this.text.set_auto_grow(4, 8);
    this.branch = InputState.new({ value: branchName(number, title) });
    this.branch.on("change", (_e, cx) => { this.error = null; cx.notify(); });
    this.branch.on("submit", (_e, cx) => this.send(cx));
    cx.spawn(async (cx) => {
      this.agents = (await knownAgents().catch(() => [])).filter((a) => a.installed);
      if (this.agents.length && this.launch === "terminal") this.launch = this.agents[0].key;
      cx.notify();
    });
  }

  // Each step stops at the first failure with git's or gh's own message; nothing is forced or deleted.
  async create(branch) {
    const cwd = this.folder, call = async (program, args) => {
      const r = await exec(program, args, { cwd });
      if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim() || `${program} ${args[0]} failed`);
      return r.stdout;
    };
    const view = JSON.parse(await call("gh", ["repo", "view", "--json", "nameWithOwner,defaultBranchRef"])), main = view.defaultBranchRef?.name;
    if (view.nameWithOwner?.toLowerCase() !== this.repo.toLowerCase()) throw new Error(`${cwd} is not a checkout of ${this.repo}.`);
    if (!main) throw new Error("The repository has no default branch.");
    const path = worktreePath(this.root, home(), this.repo, branch);
    const known = await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd });
    if (known.code === 0) throw new Error("That branch already exists. Choose another name.");
    if (known.code !== 1) throw new Error(known.stderr.trim() || "Could not check the existing branches.");
    if (await fs.stat(path).then(() => true, () => false)) throw new Error(`${path} already exists.`);
    await call("git", ["fetch", "--no-tags", "--", "origin", main]);
    await call("git", ["worktree", "add", "-b", branch, "--", path, `origin/${main}`]);
    this.path = path;
  }

  open() {
    const agent = this.agents.find((a) => a.key === this.launch), message = this.text.value().trim();
    try { run("space.new", { folder: this.path, machine: "", ...(agent ? { argv: agent.run, ...(message ? { task: asText(message) } : {}) } : {}) }); }
    catch (e) { throw new Error(`Worktree created at ${this.path}. Could not open it: ${e?.message ?? e}`); }
  }

  // Once the worktree exists, a retry only opens it again.
  send(cx) {
    const branch = this.branch.value().trim(), bad = this.path ? null : branchError(branch);
    if (this.busy) return;
    if (bad) { this.error = bad; cx.notify(); return; }
    this.busy = true; this.error = null; cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (!this.path) await this.create(branch);
        this.open();
        notify({ title: "Worktree opened", body: this.path, level: "success", timeout: 2500 });
        closeOverlay(this.overlay);
      } catch (e) { this.error = String(e?.message ?? e); }
      finally { this.busy = false; cx.notify(); }
    });
  }

  render() {
    const t = theme(), branch = this.branch.value().trim(), bad = this.path ? null : branchError(branch), agent = this.agents.some((a) => a.key === this.launch);
    const label = (text) => div().text_size(TEXT.caption).font_semibold().text_color(t.dim).child(text);
    return v_flex().id("start").size_full().min_h(0).p(20).gap(10).bg(t.background).text_color(t.foreground).text_size(TEXT.body)
      .child(div().text_size(TEXT.heading).font_semibold().child("Start agent"))
      .child(div().text_color(t.muted).child(`A new branch from the default branch of ${this.repo}, in its own worktree`))
      .child(label("Branch"))
      .child(div().id("start-branch").h(SIZE.button).px(10).flex().items_center().rounded(6).border_1().border_color(bad && branch ? t.ansi1 : t.border).cursor_text()
        .child(Input.new(this.branch).h_full().text_size(TEXT.body).text_color(t.foreground)))
      .child(div().text_size(TEXT.caption).text_color(bad && branch ? t.ansi1 : t.muted).truncate().child(bad && branch ? bad : this.path ?? worktreePath(this.root, home(), this.repo, branch)))
      .child(label("Open with"))
      .child(h_flex().flex_wrap().gap(6)
        .children([{ key: "terminal", name: "Terminal" }, ...this.agents].map((c) => this.button(`start-${c.key}`, c.name, t, (_e, cx) => { this.launch = c.key; cx.notify(); }, { primary: c.key === this.launch, enabled: !this.busy }))))
      .child(label(agent ? "Message for the agent" : "Message (a terminal is not sent one)"))
      .child(div().id("start-message").flex_1().min_h(0).overflow_y_scrollbar().px(12).py(10).rounded(6).border_1().border_color(t.border).cursor_text()
        .child(Textarea.new(this.text).w_full().text_size(TEXT.body).text_color(agent ? t.foreground : t.dim)))
      .child(div().text_size(TEXT.small).text_color(t.ansi1).child(this.error ?? ""))
      .child(h_flex().gap(8).items_center().justify_end()
        .child(this.button("start-cancel", "Cancel", t, () => closeOverlay(this.overlay)))
        .child(this.button("start-confirm", this.busy ? "Starting…" : this.path ? "Open" : "Start", t, (_e, cx) => this.send(cx), { primary: true, enabled: !this.busy && !bad })));
  }
}
