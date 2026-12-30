import isolation from '../../examples/leader-isolation.json' with { type: 'json' }
import crash from '../../examples/leader-crash.json' with { type: 'json' }
import loss from '../../examples/quorum-loss.json' with { type: 'json' }
import storm from '../../examples/packet-storm.json' with { type: 'json' }
import conflict from '../../examples/conflicting-commits.json' with { type: 'json' }
import catchup from '../../examples/snapshot-catch-up.json' with { type: 'json' }
import type { Scenario } from '../model.ts'
import { validateScenario } from '../validate.ts'

/** The browser and the CLI both run the editable JSON examples on disk. */
export const scenarios: Scenario[] = [isolation, crash, loss, storm, conflict, catchup].map(validateScenario)
