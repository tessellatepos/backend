import {
    index,
    pgTable,
    pgEnum,
    timestamp,
    text,
    integer,
    boolean,
    varchar,
    jsonb,
    primaryKey,
    uniqueIndex,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// LOCAL is a till that runs in a staff browser: no pairing code, no hardware.
export const deviceTypeEnum = pgEnum("device_type", [
    "TERMINAL",
    "MOBILE_READER",
    "LOCAL",
]);

export const pricingTypeEnum = pgEnum("pricing_type", ["FIXED", "VARIABLE"]);

export const configDevicesTable = pgTable(
    "tessellate-devices-config",
    {
        id: varchar("id", { length: 12 }).primaryKey(),
        createdAt: timestamp("entry_created_at", {
            withTimezone: true,
        }).defaultNow(),
        pairingCode: varchar("paring_code", { length: 8 }),
        codeCreatedAt: timestamp("code_created_at", {
            withTimezone: true,
        }).defaultNow(),
        pairedAt: timestamp("paired_at", { withTimezone: true }),
        squareLocation: varchar("square_location", { length: 255 }),
        customerFacing: boolean("customer_facing"),
        deviceHardwareId: text("device_hardware_id"),
        deviceType: deviceTypeEnum("device_type"),
        squareDeviceId: text("square_device_id"),
        squareDeviceCodeId: text("square_device_code_id"),
        squarePairBy: timestamp("square_pair_by", { withTimezone: true }),
        // sha-256 (hex) of the device's API token; the token itself is never stored.
        deviceTokenHash: text("device_token_hash").unique(),
    },
    (table) => [
        // At most one LOCAL till per location, so concurrent creates cannot race.
        uniqueIndex("tessellate_devices_one_local_per_location")
            .on(table.squareLocation)
            .where(sql`tessellate_is_local_till(${table.deviceType})`),
    ],
);

export const configSystemTable = pgTable("tessellate-system-config", {
    id: integer("id").primaryKey(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    encryptedAccessToken: text("encrypted_access_token").notNull(),
    encryptedRefreshToken: text("encrypted_refresh_token").notNull(),
    applicationId: text("application_id"),
    locationId: text("location_id"),
    merchantId: text("merchant_id"),
    tokenExpiresAt: timestamp("token_expires_at", { withTimezone: true }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
        withTimezone: true,
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

/**
 * The PIN that unlocks settings on a paired device (the mobile app asks the
 * backend to check it). Single row, id 1. Only a salted scrypt hash is
 * stored, in services/adminPin.ts format.
 */
export const adminPinTable = pgTable("tessellate-admin-pin", {
    id: integer("id").primaryKey(),
    pinHash: text("pin_hash").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
});

/**
 * Owner-managed settings for plugin sign-in methods. `config` is a JSON
 * document (client id and secret, discovery URL, scopes) encrypted with
 * services/crypto.ts; it is never stored or returned in plaintext.
 */
export const authProviderSettingsTable = pgTable("tessellate-auth-providers", {
    providerId: text("provider_id").primaryKey(),
    pluginName: text("plugin_name").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    config: text("config").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
});

/**
 * People who sign in through a plugin's member login. They are not host
 * users: no roles, no staff sessions. `plugin` + `provider` + `external_id`
 * identify the person at the provider. `customer_id` is a soft link to the
 * customers table, set by staff.
 */
export const membersTable = pgTable(
    "tessellate-members",
    {
        id: varchar("id", { length: 64 }).primaryKey(),
        plugin: text("plugin").notNull(),
        provider: text("provider").notNull(),
        external_id: text("external_id").notNull(),
        display_name: text("display_name").notNull().default(""),
        email: text("email").notNull().default(""),
        // "active" | "pending" | "disabled"
        status: text("status").notNull(),
        customer_id: text("customer_id"),
        created_at: timestamp("created_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
        updated_at: timestamp("updated_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
        last_login_at: timestamp("last_login_at", { withTimezone: true }),
    },
    (table) => [
        uniqueIndex("tessellate_members_identity").on(
            table.plugin,
            table.provider,
            table.external_id,
        ),
        index("tessellate_members_plugin_status").on(
            table.plugin,
            table.status,
        ),
    ],
);

/**
 * Member sessions. Only the SHA-256 of the token is stored. Deleting or
 * disabling a member removes its sessions.
 */
export const memberSessionsTable = pgTable(
    "tessellate-member-sessions",
    {
        token_hash: text("token_hash").primaryKey(),
        member_id: varchar("member_id", { length: 64 })
            .notNull()
            .references(() => membersTable.id, { onDelete: "cascade" }),
        expires_at: timestamp("expires_at", { withTimezone: true }).notNull(),
        created_at: timestamp("created_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
    },
    (table) => [index("tessellate_member_sessions_member").on(table.member_id)],
);

/**
 * Owner-managed settings for plugin member logins. `config` is a JSON
 * document (client id and secret) encrypted with services/crypto.ts; it is
 * never stored or returned in plaintext.
 */
export const memberSourcesTable = pgTable(
    "tessellate-member-sources",
    {
        plugin: text("plugin").notNull(),
        provider: text("provider").notNull(),
        enabled: boolean("enabled").notNull().default(false),
        // null keeps the plugin's own choice.
        signup: text("signup"),
        config: text("config").notNull(),
        updated_at: timestamp("updated_at", { withTimezone: true })
            .notNull()
            .defaultNow(),
    },
    (table) => [primaryKey({ columns: [table.plugin, table.provider] })],
);

/**
 * First-run setup state: a single row (id 1) once setup has been marked
 * complete. Kept apart from the system config, whose Square token columns
 * are required.
 */
export const setupStateTable = pgTable("tessellate-setup-state", {
    id: integer("id").primaryKey(),
    completedAt: timestamp("completed_at", { withTimezone: true }).notNull(),
});

/**
 * The runtime-selected provider: a single row (id 1). Written by the provider
 * switch endpoint; the PROVIDER env var only seeds the default when unset.
 */
export const configProviderTable = pgTable("tessellate-provider-config", {
    id: integer("id").primaryKey(),
    provider: varchar("provider", { length: 32 }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const ordersTable = pgTable(
    "tessellate-orders",
    {
        id: text("id"),
        locationId: text("location_id").notNull(),
        referenceId: varchar("reference_id", { length: 255 }).primaryKey(),
        sourceName: varchar("source_name", { length: 255 }),
        // The till device that created or took payment for an in-person order.
        deviceId: varchar("device_id", { length: 64 }),
        // Set only for orders created through a gateway credential; these are the
        // orders the open-order cap counts and the expiry job may cancel.
        createdByCredential: varchar("created_by_credential", { length: 255 }),
        // Set once an invoice is sent for the order; invoiced orders never expire.
        invoicedAt: timestamp("invoiced_at", { withTimezone: true }),
        customerId: varchar("customer_id", { length: 255 }),
        lineItems: jsonb("line_items"),
        taxes: jsonb("taxes"),
        discounts: jsonb("discounts").notNull(),
        netAmount: jsonb("net_amount"),
        roundingAdjustment: jsonb("rounding_adjustment"),
        tenders: jsonb("tenders"),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
        state: varchar("state", { length: 20 }),
        version: integer("version"),
        totalMoney: jsonb("total_money"),
        totalTaxMoney: jsonb("total_tax_money"),
        totalDiscountMoney: jsonb("total_discount_money"),
        totalTipMoney: jsonb("total_tip_money"),
        totalServiceChargeMoney: jsonb("total_service_charge_money"),
    },
    (table) => [
        index("tessellate_orders_location_created_at").on(
            table.locationId,
            table.createdAt.desc(),
        ),
        index("tessellate_orders_device_id").on(table.deviceId),
    ],
);

export const catalogItemsTable = pgTable("tessellate-catalog-items", {
    id: varchar("id", { length: 255 }).primaryKey(),
    name: text("name"),
    displayName: text("display_name"),
    labelColor: varchar("label_color", { length: 20 }),
    isTaxable: boolean("is_taxable"),
    isArchived: boolean("is_archived").default(false),
    image: text("image"),
    // Not written by a provider sync, so a Square item keeps the channels set
    // here. A provider cannot say where Tessellate may sell an item.
    channels: text("channels")
        .array()
        .notNull()
        .default(sql`ARRAY['pos']::text[]`),
    // "synced" rows mirror a provider's catalog (Square) and are replaced by
    // its sync; "local" rows were created here and no sync may touch them.
    origin: varchar("origin", { length: 16 }).notNull().default("synced"),
    providerMetadata: jsonb("provider_metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const catalogItemVariationsTable = pgTable(
    "tessellate-catalog-item-variations",
    {
        variationId: varchar("variation_id", { length: 255 }).primaryKey(),
        itemId: varchar("item_id", { length: 255 })
            .notNull()
            .references(() => catalogItemsTable.id),
        name: text("name"),
        sku: varchar("sku", { length: 255 }),
        upc: varchar("upc", { length: 255 }),
        ordinal: text("ordinal"),
        pricingType: pricingTypeEnum("pricing_type"),
        priceMoney: jsonb("price_money"),
        locationOverrides: jsonb("location_overrides"),
        trackInventory: boolean("track_inventory"),
        // Null follows the item's channels.
        channels: text("channels").array(),
        providerMetadata: jsonb("provider_metadata"),
        createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
        updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
    },
);

export const catalogCategoriesTable = pgTable("tessellate-catalog-categories", {
    id: varchar("id", { length: 255 }).primaryKey(),
    name: text("name"),
    parentCategoryId: varchar("parent_category_id", {
        length: 255,
    }),
    imageId: varchar("image_id", { length: 255 }),
    imageURL: text("image_url"),
    origin: varchar("origin", { length: 16 }).notNull().default("synced"),
    providerMetadata: jsonb("provider_metadata"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const catalogItemCategoriesTable = pgTable(
    "tessellate-catalog-item-categories",
    {
        itemId: varchar("item_id", { length: 255 })
            .notNull()
            .references(() => catalogItemsTable.id),
        categoryId: varchar("category_id", { length: 255 })
            .notNull()
            .references(() => catalogCategoriesTable.id),
    },
    (table) => [primaryKey({ columns: [table.itemId, table.categoryId] })],
);

export const catalogItemLocationsTable = pgTable(
    "tessellate-catalog-item-locations",
    {
        itemId: varchar("item_id", { length: 255 })
            .notNull()
            .references(() => catalogItemsTable.id),
        locationId: varchar("location_id", { length: 255 }).notNull(),
    },
    (table) => [primaryKey({ columns: [table.itemId, table.locationId] })],
);

export const locationsTable = pgTable("tessellate-locations", {
    id: varchar("id", { length: 255 }).primaryKey(),
    name: text("name").notNull(),
    address: jsonb("address").notNull(),
    currency: varchar("currency", { length: 3 }).notNull(),
    phoneNumber: text("phone_number"),
    websiteUrl: text("website_url"),
    email: text("email"),
    hours: jsonb("hours"),
    logoUrl: text("logo_url"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
});

export const customersTable = pgTable("tessellate-customers", {
    id: varchar("id", { length: 255 }).primaryKey(),
    givenName: text("given_name"),
    familyName: text("family_name"),
    companyName: text("company_name"),
    email: text("email"),
    phoneNumber: text("phone_number"),
    address: jsonb("address"),
    birthday: varchar("birthday", { length: 10 }),
    note: text("note"),
    tags: jsonb("tags").notNull().default([]),
    provider: varchar("provider", { length: 50 }).notNull(),
    providerId: varchar("provider_id", { length: 255 }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const pluginRegistryTable = pgTable("tessellate-plugin-registry", {
    id: varchar("id", { length: 255 }).primaryKey().notNull(),
    version: varchar("version", { length: 255 }),
    source: jsonb("source_ref"),
    sha256: varchar("sha256", { length: 255 }),
    tables: jsonb("tables"),
    installedAt: timestamp("installed_at"),
});

// Gateway API credentials: a client id (the primary key) and a hashed client
// secret. The secret itself is never stored; rotation keeps the previous hash
// until its overlap ends. The webhook secret is encrypted (it must be read to
// sign deliveries).
export const apiCredentialsTable = pgTable("tessellate-api-credentials", {
    id: varchar("id", { length: 64 }).primaryKey().notNull(),
    name: varchar("name", { length: 255 }).notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull(),
    location_ids: jsonb("location_ids").$type<string[]>().notNull(),
    origins: jsonb("origins").$type<string[]>().notNull(),
    rate_limit_per_minute: integer("rate_limit_per_minute").notNull(),
    expires_at: timestamp("expires_at", { withTimezone: true }),
    webhook_url: text("webhook_url"),
    webhook_secret_encrypted: text("webhook_secret_encrypted"),
    // sha-256 (hex) of the client secret.
    secret_hash: text("secret_hash").notNull(),
    previous_secret_hash: text("previous_secret_hash"),
    previous_secret_expires_at: timestamp("previous_secret_expires_at", {
        withTimezone: true,
    }),
    created_by: text("created_by").notNull(),
    created_at: timestamp("created_at", { withTimezone: true })
        .defaultNow()
        .notNull(),
    updated_at: timestamp("updated_at", { withTimezone: true })
        .defaultNow()
        .notNull(),
    last_used_at: timestamp("last_used_at", { withTimezone: true }),
    revoked_at: timestamp("revoked_at", { withTimezone: true }),
});

// Outbound webhook deliveries to gateway credentials. One row per event per
// credential; a replay is a new row that carries the same event id and body.
export const apiWebhookDeliveriesTable = pgTable(
    "tessellate-webhook-deliveries",
    {
        id: varchar("id", { length: 64 }).primaryKey().notNull(),
        event_id: varchar("event_id", { length: 64 }).notNull(),
        event_type: varchar("event_type", { length: 64 }).notNull(),
        credential_id: varchar("credential_id", { length: 64 }).notNull(),
        body: text("body").notNull(),
        status: varchar("status", { length: 16 }).notNull(),
        attempts: integer("attempts").notNull().default(0),
        next_attempt_at: timestamp("next_attempt_at", {
            withTimezone: true,
        }).notNull(),
        last_status_code: integer("last_status_code"),
        last_error: varchar("last_error", { length: 200 }),
        replay_of: varchar("replay_of", { length: 64 }),
        created_at: timestamp("created_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
        delivered_at: timestamp("delivered_at", { withTimezone: true }),
    },
    (table) => [
        index("tessellate-webhook-deliveries-due").on(
            table.status,
            table.next_attempt_at,
        ),
        index("tessellate-webhook-deliveries-credential").on(
            table.credential_id,
            table.created_at,
        ),
    ],
);

// One attempt to collect payment for an online order (a hosted checkout or an
// invoice). An order can have several: an expired checkout, then an invoice.
export const onlinePaymentsTable = pgTable(
    "tessellate-online-payments",
    {
        id: varchar("id", { length: 64 }).primaryKey().notNull(),
        order_reference: varchar("order_reference", { length: 255 })
            .notNull()
            .references(() => ordersTable.referenceId, { onDelete: "cascade" }),
        processor_id: varchar("processor_id", { length: 64 }).notNull(),
        kind: varchar("kind", { length: 16 }).notNull(),
        external_id: varchar("external_id", { length: 255 }).notNull(),
        url: text("url"),
        status: varchar("status", { length: 16 }).notNull(),
        amount: jsonb("amount").notNull(),
        due_date: varchar("due_date", { length: 10 }),
        // When the hosted page stops accepting payment; null if it never does.
        expires_at: timestamp("expires_at", { withTimezone: true }),
        created_at: timestamp("created_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
        updated_at: timestamp("updated_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
    },
    (table) => [
        uniqueIndex("tessellate-online-payments-external").on(
            table.processor_id,
            table.external_id,
        ),
        index("tessellate-online-payments-order").on(table.order_reference),
    ],
);

// Per-location processor settings. `config` is a JSON object of keys and
// secrets encrypted with services/crypto.ts; it is never returned by the API.
export const paymentProcessorSettingsTable = pgTable(
    "tessellate-payment-processor-settings",
    {
        processor_id: varchar("processor_id", { length: 64 }).notNull(),
        location_id: varchar("location_id", { length: 255 }).notNull(),
        enabled: boolean("enabled").notNull().default(false),
        config_encrypted: text("config_encrypted"),
        updated_at: timestamp("updated_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
    },
    (table) => [
        primaryKey({ columns: [table.processor_id, table.location_id] }),
    ],
);

// Hosts the owner has accepted plugin installs from, beyond the built-in
// allowlist, and the access token saved for each. `token_encrypted` is
// encrypted with services/crypto.ts and never returned by the API.
export const pluginHostsTable = pgTable("tessellate-plugin-hosts", {
    host: varchar("host", { length: 255 }).primaryKey(),
    trusted: boolean("trusted").notNull().default(false),
    token_encrypted: text("token_encrypted"),
    accepted_by: varchar("accepted_by", { length: 255 }),
    accepted_at: timestamp("accepted_at", { withTimezone: true }),
    updated_at: timestamp("updated_at", { withTimezone: true })
        .defaultNow()
        .notNull(),
});

// ---------------------------------------------------------------------------
// better-auth tables
//
// Hand-written from better-auth's core schema plus the `admin` and `username`
// plugin schemas (the better-auth CLI is not usable here, see the A1 notes).
// Property names must match better-auth's field names; the SQL table and
// column names are ours. services/auth.ts hands these to the Drizzle adapter
// through its `schema` option, keyed by better-auth's model names.
// ---------------------------------------------------------------------------

export const authUserTable = pgTable("tessellate-auth-user", {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    // username plugin
    username: text("username").unique(),
    displayUsername: text("display_username"),
    // admin plugin
    role: text("role"),
    banned: boolean("banned").default(false),
    banReason: text("ban_reason"),
    banExpires: timestamp("ban_expires", { withTimezone: true }),
});

export const authSessionTable = pgTable("tessellate-auth-session", {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
        .notNull()
        .references(() => authUserTable.id, { onDelete: "cascade" }),
    // admin plugin
    impersonatedBy: text("impersonated_by"),
});

export const authAccountTable = pgTable("tessellate-auth-account", {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
        .notNull()
        .references(() => authUserTable.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
        withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
        withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull(),
});

export const authVerificationTable = pgTable("tessellate-auth-verification", {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
        .notNull()
        .defaultNow(),
});

/** The better-auth tables keyed by better-auth model name, for the adapter. */
export const authSchema = {
    user: authUserTable,
    session: authSessionTable,
    account: authAccountTable,
    verification: authVerificationTable,
};

/**
 * One row per plugin tender settlement of an order, keyed by the reference
 * the plugin returned. The reference is kept in full (`text`: a plugin may
 * return any length) and keyed by its SHA-256 hex, which is fixed-length and
 * so always fits an index. Every state change is a conditional UPDATE, so the
 * database, not a lock lease, decides which worker may complete or reverse.
 */
export const tenderSettlementsTable = pgTable(
    "tessellate-tender-settlements",
    {
        orderId: varchar("order_id", { length: 255 }).notNull(),
        tenderId: varchar("tender_id", { length: 255 }).notNull(),
        reference: text("reference").notNull(),
        referenceHash: varchar("reference_hash", { length: 64 }).notNull(),
        // authorized | paying | completed | compensating | reversed | ambiguous
        state: varchar("state", { length: 20 }).notNull(),
        // Set with the approval when a provider records the tender (Square):
        // the provider, and the amount and currency that were approved. Null
        // for a tender the local provider settled, and on older rows.
        provider: varchar("provider", { length: 20 }),
        chargeAmount: text("charge_amount"),
        chargeCurrency: varchar("charge_currency", { length: 3 }),
        // Who may ask the provider to record the payment now: the token of
        // the request that moved the row to `paying`.
        providerAskedBy: varchar("provider_asked_by", { length: 36 }),
        // The provider's payment (written when the order is completed) and its
        // refund with the refund's last known status. A `reversed` row with a
        // payment id and no COMPLETED refund means a refund is still owed.
        providerPaymentId: text("provider_payment_id"),
        providerRefundId: text("provider_refund_id"),
        providerRefundStatus: varchar("provider_refund_status", { length: 20 }),
        createdAt: timestamp("created_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
        updatedAt: timestamp("updated_at", { withTimezone: true })
            .defaultNow()
            .notNull(),
    },
    (table) => [
        primaryKey({
            columns: [table.orderId, table.tenderId, table.referenceHash],
        }),
    ],
);
