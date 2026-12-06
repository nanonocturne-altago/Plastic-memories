import { randomUUID } from 'node:crypto';
import { scopeKey } from '../dsh/scope.mjs';
import { sourceMentions } from './decision-language.mjs';
import { requestedPageTitle } from '../dsh/page-language.mjs';
import { namedDecisions, workTitles } from '../dsh/memory-contract.mjs';

const slots = ['overview', 'decisions', 'followup'];
export class PageError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
function requirePage(condition, message, status = 400) {
  if (!condition) throw new PageError(status, message);
}
export function pageTitle(value) {
  requirePage(
    typeof value === 'string' &&
      value.trim().length > 0 &&
      value.trim().length <= 80 &&
      !/[《》\p{Cc}]/u.test(value),
    '请输入不带书名号的主题名称。'
  );
  return value.trim();
}
const stamp = () => new Date().toISOString();
const empty = () => slots.map((id) => ({ id, text: '', refs: [], locked: false, author: 'user' }));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function openProjectPages(db, transaction, pack) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS project_pages(scope TEXT NOT NULL,title TEXT NOT NULL,policy TEXT,route TEXT,epoch INTEGER NOT NULL DEFAULT 0,rev INTEGER NOT NULL DEFAULT 0,draft TEXT,job TEXT,error TEXT,PRIMARY KEY(scope,title));' +
      'CREATE TABLE IF NOT EXISTS project_page_versions(scope TEXT NOT NULL,title TEXT NOT NULL,rev INTEGER NOT NULL,body TEXT NOT NULL,author TEXT NOT NULL,at TEXT NOT NULL,action TEXT NOT NULL,PRIMARY KEY(scope,title,rev));'
  );
  // Running requests belong to the process which obtained consent.
  db.prepare("UPDATE project_pages SET job=NULL,error='服务已重启，请重新起草。' WHERE job IS NOT NULL").run();
  const get = db.prepare('SELECT * FROM project_pages WHERE scope=? AND title=?');
  const version = db.prepare('SELECT * FROM project_page_versions WHERE scope=? AND title=? AND rev=?');
  const list = db.prepare('SELECT * FROM project_pages WHERE scope=? ORDER BY title');
  const facts = db.prepare(
    "SELECT logical_key AS key,revision,text FROM recallable_memories WHERE scope_key=? AND COALESCE(json_extract(metadata_json,'$.status'),'confirmed')<>'proposed' AND (instr(text,?)>0 OR instr(text,?)>0) ORDER BY event_at DESC,updated_at DESC,key DESC"
  );
  function row(scope, title) {
    return (
      get.get(scopeKey(scope), title) ?? {
        scope: scopeKey(scope),
        title,
        rev: 0,
        epoch: 0,
        policy: null,
        route: null,
      }
    );
  }
  function body(r, rev = r.rev) {
    return rev ? JSON.parse(version.get(r.scope, r.title, rev).body) : empty();
  }
  function availableFacts(scope, title) {
    const latest = new Map(),
      active = new Map();
    const prefix = title + '的', wrapped = '《' + title + '》';
    const states = new Map();
    for (const fact of facts.iterate(scopeKey(scope), wrapped, prefix)) {
      const titles = workTitles(fact.text);
      const bare = !titles.length;
      if (bare) {
        // A bare mention qualifies only as the sole owner of a simple assertion.
        // Never associate a page by an arbitrary substring in a fact's value.
        if (fact.text.slice(fact.text.indexOf(prefix) + prefix.length).includes('的')) continue;
        if (/[，,。！？!?；;\n].+/u.test(fact.text.trim()) || /以及|同时|并且|[、]/u.test(fact.text)) continue;
      } else if (titles.length !== 1 || titles[0] !== title) continue;
      const entries = bare ? new Map() : namedDecisions(fact.text, title, pack);
      const mentions = sourceMentions(fact.text, scope);
      if (bare && (mentions.length !== 1 || mentions[0].owner !== title || !mentions[0].state)) continue;
      let replaced = false;
      for (const mention of mentions) {
        if (!mention.state || mention.owner !== (bare ? title : wrapped)) continue;
        const latest = states.get(mention.attribute);
        if (latest && (!pack || bare || latest.bare) && latest.state !== mention.state) replaced = true;
        if (!latest) states.set(mention.attribute, { state: mention.state, bare });
      }
      if (replaced) continue;
      const superseded = [...entries].some(([name, value]) => latest.has(name) && latest.get(name) !== value);
      if (!superseded) active.set(fact.key, fact);
      for (const [name, value] of entries) if (!latest.has(name)) latest.set(name, value);
    }
    return active;
  }
  function sources(scope, title) {
    return [...availableFacts(scope, title).values()].slice(0, 24);
  }
  function valid(ref, scope, title, active = availableFacts(scope, title)) {
    return Number.isSafeInteger(ref?.revision) && active.get(ref.key)?.revision === ref.revision;
  }
  function inspect(sections, scope, title, active = availableFacts(scope, title)) {
    return sections.map((s) => {
      const stale = s.refs.some((ref) => !valid(ref, scope, title, active));
      return { ...s, ...(stale ? { stale: true } : {}) };
    });
  }
  function versionCheck(r, input) {
    requirePage(input.revision === r.rev && input.epoch === r.epoch, '页面或授权已改变，请刷新后重新比较。', 409);
  }
  function draftCheck(r, input) {
    const d = r.draft && JSON.parse(r.draft);
    requirePage(
      d && d.id === input.draftId && d.revision === r.rev && d.epoch === r.epoch,
      '草稿已过期，请重新起草。',
      409
    );
    return d;
  }
  function publish(r, sections, author, action) {
    const rev = r.rev + 1;
    db.prepare('INSERT INTO project_page_versions VALUES(?,?,?,?,?,?,?)').run(
      r.scope,
      r.title,
      rev,
      JSON.stringify(sections),
      author,
      stamp(),
      action
    );
    db.prepare('UPDATE project_pages SET rev=?,job=NULL,error=NULL WHERE scope=? AND title=?').run(
      rev,
      r.scope,
      r.title
    );
  }
  function edited(text, title, scope) {
    requirePage(typeof text === 'string' && text.length <= 1400, '每段最多 1400 字。');
    requirePage(
      workTitles(text).every((t) => t === title),
      '段落包含其他主题，请单独整理。',
      422
    );
    for (const { owner } of sourceMentions(text, scope)) {
      if (owner && owner !== title && !owner.includes('《') && availableFacts(scope, owner).size) {
        throw new PageError(422, '段落包含其他主题，请单独整理。');
      }
    }
    return text.trim();
  }
  function view(scope, title) {
    const r = row(scope, title),
      draft = r.draft && JSON.parse(r.draft),
      active = availableFacts(scope, title);
    const sections = inspect(body(r), scope, title, active);
    const choices = new Map([...active].slice(0, 24));
    // The model has a limited source window. The editor must also show every current citation.
    for (const section of sections) for (const ref of section.refs) {
      if (valid(ref, scope, title, active)) choices.set(ref.key, active.get(ref.key));
    }
    return {
      title,
      revision: r.rev,
      epoch: r.epoch,
      policy: r.policy,
      route: r.route,
      sections,
      sources: [...choices.values()],
      pending: Boolean(r.job),
      error: r.error,
      draft: draft
        ? {
            ...draft,
            sections: inspect(draft.sections, scope, title, active),
            stale:
              draft.revision !== r.rev ||
              draft.epoch !== r.epoch ||
              draft.sections.some((s) => s.refs.some((ref) => !valid(ref, scope, title, active))),
          }
        : null,
      versions: db
        .prepare(
          'SELECT rev,at,action,author,body FROM project_page_versions WHERE scope=? AND title=? ORDER BY rev DESC LIMIT 30'
        )
        .all(r.scope, title)
        .map(({ body: json, ...v }) => {
          const prior = body(r, v.rev - 1);
          const changed = inspect(
            JSON.parse(json).filter(
              (s) =>
                !same(
                  s,
                  prior.find((old) => old.id === s.id)
                )
            ),
            scope,
            title,
            active
          );
          return { ...v, changed, sections: inspect(JSON.parse(json), scope, title, active) };
        }),
    };
  }
  return {
    view,
    list(scope) {
      return list.all(scopeKey(scope)).map(r => {
        const summary = { title: r.title, rev: r.rev, policy: r.policy, effective: false, draft: false, staleRefs: 0 };
        if (!r.policy || r.policy === 'off') return summary;
        const sections = body(r);
        const draft = r.draft ? JSON.parse(r.draft).sections : [];
        const refs = [...sections, ...draft].flatMap(s => s.refs);
        const active = refs.length ? availableFacts(scope, r.title) : new Map();
        summary.effective = sections.some(s => s.text && s.refs.every(ref => valid(ref, scope, r.title, active)));
        summary.draft = draft.length > 0;
        summary.staleRefs = new Set(refs.filter(ref => !valid(ref, scope, r.title, active))
          .map(ref => JSON.stringify([ref.key, ref.revision]))).size;
        return summary;
      });
    },
    change(scope, title, input) {
      return transaction(() => {
        const r = row(scope, title);
        versionCheck(r, input);
        if (input.action === 'authorize') {
          requirePage(['manual', 'review', 'off'].includes(input.policy), '整理授权无效。');
          db.prepare(
            'INSERT INTO project_pages(scope,title,policy,route,epoch) VALUES(?,?,?,?,1) ON CONFLICT(scope,title) DO UPDATE SET policy=excluded.policy,route=excluded.route,epoch=epoch+1,job=NULL,error=NULL'
          ).run(r.scope, title, input.policy, input.route || null);
          return;
        }
        requirePage(r.policy && r.policy !== 'off', '请先选择页面授权。', 403);
        if (input.action === 'discard') {
          requirePage(r.draft && JSON.parse(r.draft).id === input.draftId, '草稿已改变。', 409);
          const draft = JSON.parse(r.draft);
          const rest = input.sectionId ? draft.sections.filter((s) => s.id !== input.sectionId) : [];
          requirePage(!input.sectionId || rest.length < draft.sections.length, '找不到该草稿段落。');
          db.prepare('UPDATE project_pages SET draft=?,job=NULL,error=NULL WHERE scope=? AND title=?').run(
            rest.length ? JSON.stringify({ ...draft, id: randomUUID(), sections: rest }) : null,
            r.scope,
            title
          );
          return;
        }
        if (input.action === 'undo') {
          requirePage(r.rev > 0, '没有可撤销的版本。', 409);
          const old = version.get(r.scope, title, r.rev);
          const oldRev = input.restoreRevision ?? r.rev - 1;
          requirePage(Number.isInteger(oldRev) && oldRev >= 0 && oldRev < old.rev, '恢复目标无效。');
          const sections = body(r, oldRev);
          publish(r, sections, 'user', '恢复第 ' + oldRev + ' 版');
          return;
        }
        requirePage(
          ['save', 'accept'].includes(input.action) &&
            Array.isArray(input.sections) &&
            input.sections.length > 0 &&
            input.sections.length <= slots.length,
          '段落操作无效。'
        );
        const current = body(r),
          draft = input.action === 'accept' ? draftCheck(r, input) : null;
        const seen = new Set();
        for (const item of input.sections) {
          requirePage(item && typeof item.id === 'string', '段落参数无效。');
          const target = current.find((s) => s.id === item.id);
          requirePage(target && !seen.has(item.id), '段落重复或无效。');
          seen.add(item.id);
          const text = edited(item.text, title, scope);
          if (draft) {
            const suggested = draft.sections.find((s) => s.id === item.id);
            requirePage(
              suggested && !target.locked && suggested.refs.every((ref) => valid(ref, scope, title)),
              '段落已锁定或依据已改变。',
              409
            );
            Object.assign(target, {
              text,
              refs: suggested.refs,
              author: text === suggested.text ? draft.author : 'user',
            });
          } else {
            requirePage(typeof item.locked === 'boolean', '请选择段落锁定状态。');
            const refs = item.refs ?? target.refs;
            requirePage(
              Array.isArray(refs) &&
                refs.length <= 24 &&
                refs.every((ref) => ref && typeof ref.key === 'string' && valid(ref, scope, title)),
              '依据已变更，请重新选择当前事实。',
              409
            );
            Object.assign(target, {
              text,
              locked: item.locked,
              refs: refs.map(({ key, revision }) => ({ key, revision })),
              author: 'user',
            });
          }
        }
        publish(r, current, 'user', draft ? '审核草稿' : '手动编辑');
        if (draft) {
          const remaining = draft.sections.filter((s) => !seen.has(s.id));
          const next = remaining.length
            ? JSON.stringify({ ...draft, id: randomUUID(), revision: r.rev + 1, sections: remaining })
            : null;
          db.prepare('UPDATE project_pages SET draft=? WHERE scope=? AND title=?').run(next, r.scope, title);
        }
      });
    },
    begin(scope, title, input, route) {
      return transaction(() => {
        const r = row(scope, title);
        versionCheck(r, input);
        requirePage(
          ['review', 'manual'].includes(r.policy) && r.route === route.id,
          '当前页面未授权使用这个模型。',
          403
        );
        requirePage(!r.job, '这页已有起草任务。', 409);
        const src = sources(scope, title);
        requirePage(src.length, '当前主题没有可引用的有效事实。', 422);
        const sections = inspect(body(r), scope, title).filter((s) => !s.locked);
        requirePage(sections.length, '所有段落均已锁定。', 409);
        const job = {
          id: randomUUID(),
          scope,
          title,
          revision: r.rev,
          epoch: r.epoch,
          route: route.id,
          author: route.label,
          sources: src,
          sections: sections.map(({ id, text, stale }) => ({ id, text: stale ? '' : text })),
          started: Date.now(),
        };
        db.prepare('UPDATE project_pages SET job=?,error=NULL WHERE scope=? AND title=?').run(
          job.id,
          r.scope,
          title
        );
        return job;
      });
    },
    active(job) {
      const r = row(job.scope, job.title);
      if (r.job !== job.id) return false;
      const active = availableFacts(job.scope, job.title);
      return (
        r.rev === job.revision &&
        r.epoch === job.epoch &&
        r.route === job.route &&
        r.policy !== 'off' &&
        job.sources.every((ref) => valid(ref, job.scope, job.title, active))
      );
    },
    fail(job, error) {
      db.prepare('UPDATE project_pages SET job=NULL,error=? WHERE scope=? AND title=? AND job=?').run(
        error,
        scopeKey(job.scope),
        job.title,
        job.id
      );
    },
    finish(job, output) {
      transaction(() => {
        requirePage(this.active(job), '起草期间授权、来源或页面已改变。', 409);
        requirePage(
          Array.isArray(output?.sections) && output.sections.length > 0 && output.sections.length <= slots.length,
          '模型没有返回可审核的段落。',
          422
        );
        const seen = new Set();
        let omitted = 0;
        const sections = output.sections.flatMap((s) => {
          requirePage(
            s && job.sections.some((p) => p.id === s.id) && !seen.has(s.id),
            '模型返回了重复或锁定的段落。',
            422
          );
          seen.add(s.id);
          const text = edited(s.text, job.title, job.scope);
          requirePage(Array.isArray(s.sources) && s.sources.length <= 24, '模型段落的依据无效。', 422);
          if (!text || !s.sources.length) {
            omitted++;
            return [];
          }
          const refs = [...new Set(s.sources)].map((key) => {
            const source = job.sources.find((f) => f.key === key);
            requirePage(source, '模型引用不属于本页。', 422);
            return { key: source.key, revision: source.revision };
          });
          return { id: s.id, text, refs, author: job.author, locked: false };
        });
        requirePage(sections.length, '模型没有返回有依据的段落。', 422);
        const draft = {
          id: job.id,
          omitted,
          revision: job.revision,
          epoch: job.epoch,
          author: job.author,
          at: stamp(),
          sections,
        };
        db.prepare('UPDATE project_pages SET job=NULL,error=NULL,draft=? WHERE scope=? AND title=?').run(
          JSON.stringify(draft),
          scopeKey(job.scope),
          job.title
        );
      });
    },
    recall(scope, query) {
      if (!/整理|回顾|总结|串联|梳理|项目页|认识页|来龙去脉|进展|后来|改过|变化/u.test(query)) return [];
      const titles = workTitles(query);
      const bare = titles.length ? undefined : requestedPageTitle(query);
      return (bare ? [bare] : titles)
        .slice(0, 3)
        .flatMap((title) => {
          const r = row(scope, title);
          if (!r.policy || r.policy === 'off' || !r.rev) return [];
          return inspect(body(r), scope, title)
            .filter((s) => s.text && !s.stale)
            .map((s) => ({ title, revision: r.rev, id: s.id, text: s.text, refs: s.refs, author: s.author }));
        });
    },
  };
}
