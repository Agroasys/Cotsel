import {Entity as Entity_, Column as Column_, PrimaryColumn as PrimaryColumn_, StringColumn as StringColumn_, Index as Index_, IntColumn as IntColumn_, DateTimeColumn as DateTimeColumn_, JSONColumn as JSONColumn_} from "@subsquid/typeorm-store"

@Entity_()
export class OrderEscrowV2Event {
    constructor(props?: Partial<OrderEscrowV2Event>) {
        Object.assign(this, props)
    }

    @PrimaryColumn_()
    id!: string

    @StringColumn_({nullable: false})
    chainId!: string

    @StringColumn_({nullable: false})
    escrowAddress!: string

    @Index_("idx_order_escrow_v2_event_order_key_d7cf526c")
    @StringColumn_({nullable: true})
    orderKey!: string | undefined | null

    @Index_("idx_order_escrow_v2_event_event_name_2d633743")
    @StringColumn_({nullable: false})
    eventName!: string

    @Index_("idx_order_escrow_v2_event_block_number_ee473f03")
    @IntColumn_({nullable: false})
    blockNumber!: number

    @StringColumn_({nullable: false})
    blockHash!: string

    @Index_("idx_order_escrow_v2_event_tx_hash_406f4216")
    @StringColumn_({nullable: false})
    txHash!: string

    @IntColumn_({nullable: false})
    transactionIndex!: number

    @IntColumn_({nullable: false})
    logIndex!: number

    @DateTimeColumn_({nullable: false})
    occurredAt!: Date

    @JSONColumn_({nullable: false})
    parameters!: unknown
}
