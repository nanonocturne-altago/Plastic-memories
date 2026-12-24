import { identifierPosition } from './history-store.mjs';
import { recallTerms, separateScripts } from './text.mjs';

const canonical = s => separateScripts(s).toLowerCase();

// Match the complete token, including the case and any internal separators.
// Punctuation in the surrounding question is not part of an identifier.
function identifiers(query) {
  const parts = query.match(/[a-z0-9]+(?:[._-][a-z0-9]+)*/giu) ?? [];
  return [...new Set(parts.filter(s => /[a-z]/i.test(s) && (/\d/.test(s) || /[._-].*[._-]/.test(s))))];
}

// Follow the existing Han bigram tokenizer. A gap in the set breaks the
// chain. Two overlapping bigrams supply one span, not two votes.
function fragments(text, valid = new Set(recallTerms(text))) {
  const result = new Set();
  for (const run of text.match(/\p{Script=Han}+/gu) ?? []) {
    const chars = [...run];
    let start = 0;
    for (let i = 1; i <= chars.length; i++) {
      if (i < chars.length && valid.has(chars[i - 1] + chars[i])) continue;
      if (i - start >= 3) result.add(chars.slice(start, i).join(''));
      start = i;
    }
  }
  return [...result];
}

function spans(parts, text, valid) {
  const found = new Set();
  for (const part of parts) {
    for (const value of fragments(part, valid)) {
      if (text.includes(value)) found.add(value);
    }
  }
  const values = [...found];
  return values.filter(v => !values.some(w => w !== v && w.includes(v)));
}

// A shared class name (the final bigram) is weak evidence when two full
// names disagree. Check both sides for actual qualifiers. Do not veto on
// the basis of an isolated noun, or a modifier inserted into the same name.
function contradicts(suffix, variants, source, segments, valid, names, literal) {
  const matching = variants.filter(name => source.includes(name.slice(-4)));
  if (matching.length) {
    return literal && matching.every(name => !segments.includes(name)
      && segments.some(s => s.length === name.length + 1 && s.endsWith(name)));
  }
  if (variants.some(name => recallTerms(name.slice(0, -suffix.length)).some(t => valid.has(t)))) return false;
  const competing = segments.filter(s => s.indexOf(suffix) >= 2);
  if (!competing.length) return false;
  // Without a separate attribute or literal, an intact overlapping span
  // can itself be the search target. Different modifiers are not proof
  // that it denotes a different object.
  if (!literal && names.length === 1 && source.includes(names[0].slice(-3))) return false;
  // Two independent, fully matched query phrases corroborate the object
  // more strongly than a common noun in a differently worded attribute.
  if (names.filter(n => source.includes(n)).length >= 2) return false;
  if (competing.some(s => s.endsWith(suffix) && suffix.length * 2 >= s.length)) return true;
  return spans(names, source, valid).length < 2;
}

export function qualifiedSubject(query) {
  const codes = identifiers(query);
  const quotes = [...query.matchAll(/\p{Quotation_Mark}([^\p{Quotation_Mark}\n]{2,64})\p{Quotation_Mark}/gu)]
    .map(m => canonical(m[1]));
  const names = fragments(canonical(query));
  const suffixes = new Map();
  for (const name of names) {
    if (name.length < 4) continue;
    const suffix = name.slice(-2);
    if (!suffixes.has(suffix)) suffixes.set(suffix, []);
    suffixes.get(suffix).push(name);
  }
  if (!codes.length && !quotes.length && !suffixes.size) return;
  const otherTerms = quotes.length ? recallTerms(canonical(query)).filter(t => !quotes.some(q => q.includes(t))) : [];
  return text => {
    if (codes.length && !codes.some(code => identifierPosition(text, code) >= 0)) return false;
    const source = canonical(text);
    if (quotes.length && !quotes.some(q => source.includes(q))) return false;
    // A literal field alone cannot support a qualified multi-part lookup.
    if (quotes.length && otherTerms.length && names.some(n => n.length >= 4 && !quotes.includes(n))
        && !otherTerms.some(t => source.includes(t))) return false;
    let segments, valid;
    for (const [suffix, variants] of suffixes) {
      if (source.indexOf(suffix) < 2) continue;
      valid ??= new Set(recallTerms(source));
      segments ??= fragments(source, valid);
      if (contradicts(suffix, variants, source, segments, valid, names, quotes.length)) return false;
    }
    return true;
  };
}

// Saturate only the denominator. Zero-frequency words have no positive
// evidence; the identity checks above still see the unabridged request.
export function focusScorer(original, specific, weights, df, count) {
  const k = 6;
  if (specific.length <= k) return;
  const core = specific.filter(t => df.get(t)).sort((a,b) => weights.get(b) - weights.get(a)).slice(0, k);
  if (!core.length) return;
  const total = words => words.reduce((sum, t) => sum + weights.get(t), 0);
  const cap = total(core);
  const normalized = canonical(original);
  const parts = fragments(normalized);
  if (/\s/u.test(normalized)) parts.push(...fragments(normalized.replace(/\s+/gu, '')));
  const codes = identifiers(original);
  return (text, matchedTerms, valid) => {
    if (matchedTerms.length < 2) return;
    const hits = spans(parts, canonical(text), valid);
    const exact = codes.some(code => identifierPosition(text, code) >= 0);
    const wholeWords = matchedTerms.filter(t => !/\p{Script=Han}/u.test(t) && df.get(t) === 1);
    const units = hits.length + wholeWords.length;
    const unique = count > 1 && hits.some(s => s.length >= 4 && recallTerms(s).every(t => df.get(t) === 1));
    const distinctive = matchedTerms.some(t => df.get(t) < count);
    // A single-row pool cannot establish rarity. Require joint evidence
    // from separate spans or a verified identifier in that case.
    if (!exact && !unique && !(units >= 2 && (distinctive || count === 1))) return;
    const strength = exact ? 1 : units / (1 + units);
    return { focusCoverage: Math.min(strength, total(matchedTerms) / cap), lexicalAnchor: true };
  };
}
