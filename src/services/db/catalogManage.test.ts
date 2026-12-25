import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Item } from "@tessellatepos/sdk";
import { toApiItem } from "./catalogManage";

describe("toApiItem", () => {
    it("serializes money fields to digit strings and sets variation id from itemId", () => {
        const big = BigInt(Number.MAX_SAFE_INTEGER) + 42n;
        const item: Item = {
            id: "item-1",
            name: "Espresso",
            variations: [
                {
                    itemId: "var-1",
                    name: "Single",
                    priceMoney: { amount: 0n, currency: "CAD" },
                    locationOverrides: [
                        {
                            locationId: "loc-1",
                            priceMoney: { amount: big, currency: "USD" },
                        },
                    ],
                },
                {
                    itemId: "var-2",
                    name: "No price",
                    locationOverrides: null,
                },
            ],
        };

        const apiItem = toApiItem(item);

        // Compile-time check: money amounts on ApiItem are strings, not bigints
        const _typeChecks = () => {
            // @ts-expect-error Serialized<Money>.amount is string, not bigint
            const _asBigint: bigint | undefined =
                apiItem.variations[0].priceMoney?.amount;
            void _asBigint;
        };
        void _typeChecks;

        assert.equal(apiItem.variations[0].id, "var-1");
        assert.equal(apiItem.variations[0].priceMoney?.amount, "0");
        assert.equal(apiItem.variations[0].priceMoney?.currency, "CAD");
        assert.equal(
            apiItem.variations[0].locationOverrides?.[0].priceMoney?.amount,
            "9007199254741033",
        );
        assert.equal(apiItem.variations[1].id, "var-2");
        assert.equal(apiItem.variations[1].priceMoney, undefined);
        assert.equal(apiItem.variations[1].locationOverrides, null);
        // Verify JSON output round-trips cleanly without BigInt errors
        assert.deepEqual(JSON.parse(JSON.stringify(apiItem)), {
            id: "item-1",
            name: "Espresso",
            variations: [
                {
                    id: "var-1",
                    itemId: "var-1",
                    name: "Single",
                    priceMoney: { amount: "0", currency: "CAD" },
                    locationOverrides: [
                        {
                            locationId: "loc-1",
                            priceMoney: {
                                amount: "9007199254741033",
                                currency: "USD",
                            },
                        },
                    ],
                },
                {
                    id: "var-2",
                    itemId: "var-2",
                    name: "No price",
                    locationOverrides: null,
                },
            ],
        });
    });

    it("returns an empty variations array when item.variations is null", () => {
        const apiItem = toApiItem({
            id: "item-empty",
            variations: null,
        });
        assert.deepEqual(apiItem.variations, []);
    });
});
