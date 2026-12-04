import * as language from './domain-packs/publishing/language.mjs';
import * as retrieval from './domain-packs/publishing/retrieval.mjs';
import * as story from './domain-packs/publishing/story.mjs';

const publishing = { ...language, ...retrieval, ...story };

export function publishingPack(enabled = process.env.FISH_MEMORY_PUBLISHING_COMPAT === '1') {
  return enabled === true ? publishing : null;
}
