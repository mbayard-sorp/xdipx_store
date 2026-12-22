// Lube picker (/lube) content config. Singleton, additive: no existing schema
// is touched. Design: docs/store-team/lube-picker-design.md sections 8 and 10.
//
// Wording only, plus editorial pins. Every field is optional: a blank field
// keeps the code default (app/lib/lube-lines.ts LUBE_COPY_DEFAULTS), so a
// half-filled document can never blank the page. Rules and exclusions are
// NOT content and are not editable here; they live in app/lib/lube-engine.ts.
// A pinned product is shown only when it passes the hard exclusions at render
// time, so a bad pin falls back to the ranked pick on its own.
//
// Read by app/lib/lube-config.server.ts (5-minute cache).

const FOR_KEYS = [
  'vaginal',
  'anal',
  'oral',
  'solo',
  'massage',
  'shower',
]
const WITH_KEYS = [
  'toy',
  'condoms',
  'both',
  'neither',
]
const MATERIAL_KEYS = [
  'silicone',
  'soft',
  'hard',
  'unsure',
]
const FEEL_KEYS = ['light', 'thick']
const SENSATION_KEYS = ['warming', 'cooling', 'tingling']
const CLAIM_KEYS = [
  'glycerin_free',
  'paraben_free',
  'fragrance_free',
  'vegan',
  'organic',
  'conception',
]
const NEED_KEYS = ['sensitive', 'dryness', 'conceive']

// Defaults are not repeated here so they cannot go stale: the code default in
// app/lib/lube-lines.ts (LUBE_COPY_DEFAULTS) is the source of truth.
const BLANK_KEEPS_DEFAULT = 'Leave blank to keep the code default (LUBE_COPY_DEFAULTS in app/lib/lube-lines.ts).'

const noDashes = (Rule) =>
  Rule.custom((v) => (typeof v === 'string' && /[\u2013\u2014]/.test(v) ? 'No em or en dashes (voice charter).' : true))

function wordingObject(group, name, title, keys, description) {
  return {
    name,
    title,
    group,
    type: 'object',
    description,
    options: { collapsible: true, collapsed: true },
    fields: keys.map((key) => ({
      name: key,
      title: key,
      type: 'string',
      description: BLANK_KEEPS_DEFAULT,
      validation: noDashes,
    })),
  }
}

const handleRule = (Rule) =>
  Rule.custom((v) =>
    v === undefined || v === '' || /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(v) ? true : 'A Shopify product handle, lowercase with hyphens.',
  )

export default {
  name: 'lubePickerConfig',
  title: 'Lube picker',
  type: 'document',
  __experimental_actions: 'update', // singleton: no create/delete
  groups: [
    { name: 'page', title: 'Page', default: true },
    { name: 'questions', title: 'Questions' },
    { name: 'chips', title: 'Chips' },
    { name: 'pairings', title: 'Pairing lines' },
    { name: 'pins', title: 'Pins' },
  ],
  fields: [
    { name: 'title', title: 'Page title (SEO)', type: 'string', group: 'page', description: `Register 4 to 5. ${BLANK_KEEPS_DEFAULT}`, validation: noDashes },
    { name: 'metaDescription', title: 'Meta description', type: 'text', rows: 2, group: 'page', validation: noDashes },
    { name: 'h1', title: 'H1', type: 'string', group: 'page', description: `Must contain the emphasis word. ${BLANK_KEEPS_DEFAULT}`, validation: noDashes },
    { name: 'h1Emphasis', title: 'H1 emphasis word', type: 'string', group: 'page', description: `One word from the H1, set in plum italic. ${BLANK_KEEPS_DEFAULT}` },
    { name: 'kicker', title: 'Kicker', type: 'string', group: 'page', validation: noDashes },
    { name: 'intro', title: 'Intro line', type: 'text', rows: 2, group: 'page', description: 'The one place on the page desire belongs.', validation: noDashes },

    { name: 'questionFor', title: 'Question one', type: 'string', group: 'questions', description: BLANK_KEEPS_DEFAULT, validation: noDashes },
    wordingObject('questions', 'answersFor', 'Question one answers', FOR_KEYS, 'The answer keys are fixed; only the words change.'),
    { name: 'questionWith', title: 'Question two', type: 'string', group: 'questions', validation: noDashes },
    wordingObject('questions', 'answersWith', 'Question two answers', WITH_KEYS),
    { name: 'questionMaterial', title: 'Toy material question', type: 'string', group: 'questions', validation: noDashes },
    wordingObject('questions', 'answersMaterial', 'Toy material answers', MATERIAL_KEYS),

    wordingObject('chips', 'chipsFeel', 'Feel chips', FEEL_KEYS),
    { name: 'chipFlavored', title: 'Flavored chip', type: 'string', group: 'chips', validation: noDashes },
    wordingObject('chips', 'chipsSensation', 'Sensation chips', SENSATION_KEYS),
    wordingObject('chips', 'chipsClaims', 'Label claim chips', CLAIM_KEYS, 'Claims are maker-labeled only. Never "safe", never "free of".'),
    wordingObject('chips', 'chipsNeed', 'Comfort need chips', NEED_KEYS),

    {
      name: 'pairingReasons',
      title: 'Pairing reason lines',
      type: 'array',
      group: 'pairings',
      description: 'One line per rule key. Only keys the engine emits are used: cleaner-toy, condoms-latex.',
      of: [
        {
          type: 'object',
          name: 'pairingReason',
          fields: [
            { name: 'key', title: 'Rule key', type: 'string', options: { list: ['cleaner-toy', 'condoms-latex'] } },
            { name: 'line', title: 'Line', type: 'string', validation: noDashes },
          ],
          preview: { select: { title: 'key', subtitle: 'line' } },
        },
      ],
    },

    {
      name: 'pins',
      title: 'Pinned picks',
      type: 'object',
      group: 'pins',
      description:
        'One Shopify product handle per situation. A pin shows only when it passes every rule for the answers. The default (no answers) pin must be water-based, maker-labeled for latex condoms, with no sensation effect.',
      fields: [
        { name: 'default', title: 'No answers (default)', type: 'string', validation: handleRule },
        ...FOR_KEYS.map((key) => ({ name: key, title: key, type: 'string', validation: handleRule })),
      ],
    },
  ],
  preview: {
    prepare: () => ({ title: 'Lube picker', subtitle: 'wording and pins for /lube' }),
  },
}
