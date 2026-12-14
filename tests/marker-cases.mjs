// The shared table of marker bodies and what the reader must make of them. tests/marker.test.mjs runs it against
// readMark in workflows/review-wf.js; the script tests run it against the jq definitions. Not a test file itself.
// `mark` is the exact comment text a reader must extract (null when the body holds no marker).
const DEV = 'dev-work:develop', REV = 'dev-work:review'
const hit = (name, mark, kind, fields, body = mark) => ({ name, body, mark, kind, fields })
const miss = (name, body) => ({ name, body, mark: null, kind: null, fields: [] })

export const MARKER_CASES = [
  hit('develop', '<!-- dev-work:develop revision=2 status=pending_review answer=change -->', DEV, [['revision', '2'], ['status', 'pending_review'], ['answer', 'change']], 'Fixed.\n\n<!-- dev-work:develop revision=2 status=pending_review answer=change -->'),
  hit('review', '<!-- dev-work:review round=1 disposition=blocked kind=defect severity=high likelihood=likely -->', REV,
    [['round', '1'], ['disposition', 'blocked'], ['kind', 'defect'], ['severity', 'high'], ['likelihood', 'likely']]),
  hit('reordered', '<!-- dev-work:develop answer=reply revision=3 status=ready_to_merge -->', DEV, [['answer', 'reply'], ['revision', '3'], ['status', 'ready_to_merge']]),
  hit('tabs', '<!--\tdev-work:develop\trevision=2\t-->', DEV, [['revision', '2']]),
  hit('spaces', '<!--    dev-work:review    round=4   -->', REV, [['round', '4']]),
  hit('lines', '<!--\ndev-work:develop\nrevision=2\nstatus=pending_review\n-->', DEV, [['revision', '2'], ['status', 'pending_review']]),
  hit('crlf', '<!--\r\ndev-work:review round=1\r\nreply=settled\r\n-->', REV, [['round', '1'], ['reply', 'settled']], 'x\r\n<!--\r\ndev-work:review round=1\r\nreply=settled\r\n-->'),
  hit('design example', '<!--\ndev-work:develop something=foo\t-->', DEV, [['something', 'foo']]),
  hit('no fields', '<!-- dev-work:develop -->', DEV, []),
  hit('unknown pieces', '<!-- dev-work:review round=2 hello flavour=mint = =x -->', REV, [['round', '2'], ['flavour', 'mint']]),
  hit('middle', '<!-- dev-work:develop revision=1 -->', DEV, [['revision', '1']], 'lorem '.repeat(200) + '<!-- dev-work:develop revision=1 -->' + ' ipsum'.repeat(200)),
  hit('last of several', '<!-- dev-work:develop revision=5 -->', DEV, [['revision', '5']], '<!-- dev-work:review round=1 --> a <!-- dev-work:develop revision=5 --> b <!-- plain note -->'),
  hit('proto', '<!-- dev-work:develop constructor=x __proto__=y -->', DEV, [['constructor', 'x'], ['__proto__', 'y']]),
  hit('repeated', '<!-- dev-work:develop revision=1 revision=2 -->', DEV, [['revision', '1']]),
  hit('spaced equals', '<!-- dev-work:develop revision = 2 -->', DEV, []),
  miss('developer', '<!-- dev-work:developer revision=2 -->'),
  miss('bare prefix', '<!-- dev-work: revision=2 -->'),
  miss('case', '<!-- Dev-Work:develop revision=2 -->'),
  miss('split name', '<!-- dev-work: develop revision=2 -->'),
  miss('later piece', '<!-- note dev-work:develop revision=2 -->'),
  miss('unclosed', 'text <!-- dev-work:develop revision=2'),
  miss('outside', 'dev-work:develop revision=2'),
  miss('nbsp', '<!-- dev-work:develop revision=2 -->'),
  hit('unclosed opener before', '<!-- dev-work:develop revision=2 -->', DEV, [['revision', '2']], 'adds a reader for <!-- dev-work markers\n\n<!-- dev-work:develop revision=2 -->'),
  hit('stray closer after', '<!-- dev-work:review round=3 -->', REV, [['round', '3']], '<!-- dev-work:review round=3 --> and a stray --> here'),
  hit('nested opener', '<!-- dev-work:develop revision=2 -->', DEV, [['revision', '2']], '<!-- note <!-- dev-work:develop revision=2 -->'),
  miss('angle bracket inside', '<!-- dev-work:develop revision=2 a<b -->'),
  miss('closer inside', 'x <!-- dev-work:develop revision=2 > y -->'),
  miss('empty', '<!---->'),
]
