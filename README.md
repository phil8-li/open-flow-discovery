# Open Flow Discovery

Check event prerequisites at each occurrence, with revision resets and explicit coverage.

Release engineering teams need to know which test and review preceded each deployment. A warehouse needs to know whether every reseal followed a fresh scan and weighing.

## Run locally

Node.js 22.12+ or 24. No accounts, paid APIs, model or runtime dependencies. This is a reference implementation with open work. The private npm flag prevents accidental registry publication.

~~~sh
npm test
node example.mjs
npm pack
~~~

Install the resulting tarball in a separate ESM project with npm install /absolute/path/to/open-flow-discovery-0.3.0.tgz. Import using the package name. No npm registry availability is implied.

~~~js
import {inspect} from 'open-flow-discovery'
const events=['review','publish','edit','publish'].map((step,seq)=>
  ({stream:'demo',id:seq+1,step,seq}))
const policy={scope:'demo',complete:true,
  rules:[{id:'publish-check',before:'publish',require:['review'],reset:'edit'}]}
console.log(inspect(events,policy))
~~~

discover(events, options) compares a linear path. inspect(events, policy) sorts one stream, deduplicates exact replays, and indexes rules by trigger. A forward scan tracks the most recent prerequisite and reset. Checks describe history. untriggered lists each rule with no checkpoint since its own latest reset. Unknown coverage cannot yield a passing CLI status.

Expected O(n log n + rules + evaluated requirements) time with map lookups, plus output. The evaluation budget is 100,000 requirements. The CLI input ceiling is 1 MiB. Hosts must cap emitted bytes and validate identifiers. JSON input assumes unique keys.

Run node cli.js < example.json. The sample deliberately exits 1 for review. Exit 0 means all configured rules triggered after their latest resets, with no historical gaps and complete coverage. Exit 2 means invalid input.

## Start contributing

Read [AGENTS.md](AGENTS.md), [handoff](docs/HANDOFF.md), [requirements](docs/REQUIREMENTS.md), [architecture](docs/ARCHITECTURE.md), [testing](docs/TESTING.md) and [roadmap](docs/ROADMAP.md). See the [API](index.d.ts). [MIT](LICENSE).
