# Intent: lane-provider-slots

## Raw Request
The owner asked that each order-lane slot use one provider and that several slots may share a provider, because provider plans differ: one allows four requests at once, another is unmetered but allows only one.

## Problem
The order lane calls a single provider and model for every order (the work config value). The number of orders at once is one host-wide number, so a provider with a limit of one cannot be used next to another, and the lane cannot mix providers.

## Change
`ANIMA_WORK_ORDER_PROVIDERS` lists `provider:model:slots` entries, comma separated, for example `provider-a:model-1:4,provider-b:model-2:1`. The lane runs at most the sum of the slots; each running order holds one slot and uses that entry's provider and model; entries fill in the order listed. Each session logs its provider and model.

## Desired outcome
The host operator states how many orders each provider may run at once, and the lane fills its slots accordingly.

## Constraints
No key, base URL or account is read from this value: it names providers already configured on the host.

## Success Criteria
- A provider never has more running orders than its slots.
- Unset: behaviour is unchanged. A value that cannot be read, or that names a provider the host does not have, is refused as a whole, logged, and behaviour is unchanged.

## Non-goals
The work-consumer lane (issue #740). Changing the configured fallback: a fallback call is not counted against any slot.
