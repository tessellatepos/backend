# Reader confirmation

A cashier confirms a reader payment on a local or Square order.
A second POST with the same payment id, including one racing the first,
returns the same paid order. One set of notifications runs.
Two racing requests may each run the gate; a later repeat does not.
The gate may write to the order, and holds no lock or connection.
A paid order loaded from storage after restart needs no verification.
A different payment or canceled order returns a conflict without side effects.
Square must confirm the total and currency before the order is recorded.
Local records the full order total and supplied payment id.

Earlier location and device tests only exercised rejected requests.
They missed the second local write and the repeated Square notifications.
