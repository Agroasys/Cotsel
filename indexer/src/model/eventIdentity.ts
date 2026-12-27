import { Entity, PrimaryColumn, Column } from 'typeorm';

// Internal persistence only. Excluded from the public GraphQL schema.
@Entity('indexer_event_identity')
export class IndexerEventIdentity {
  @PrimaryColumn('varchar')
  id!: string;

  @Column('varchar')
  digest!: string;
}
