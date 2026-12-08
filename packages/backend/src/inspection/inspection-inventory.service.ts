import { Inject, Injectable } from '@nestjs/common';
import type { Kysely } from 'kysely';
import type { InspectionInventory } from '@nyabase/common';
import type { NyabaseDatabase } from '../platform/persistence-pg/database.types.js';
import { PG_DATABASE } from '../platform/persistence-pg/tokens.js';
import {
  loadInspectionInventoryContent,
  stampInspectionInventory,
} from './inspection-inventory.read-model.js';

/** One inventory read: the key that identifies its content, and a stamper for sending. */
export interface InspectionInventorySnapshot {
  /** Equal for equal content: a sender skips an inventory its peer already holds. */
  readonly key: string;
  stamp(revision: number): InspectionInventory;
}

@Injectable()
export class InspectionInventoryService {
  constructor(@Inject(PG_DATABASE) private readonly database: Kysely<NyabaseDatabase>) {}

  async read(): Promise<InspectionInventorySnapshot> {
    const content = await loadInspectionInventoryContent(this.database);
    return {
      key: JSON.stringify(content),
      stamp: (revision) => stampInspectionInventory(content, revision),
    };
  }
}
