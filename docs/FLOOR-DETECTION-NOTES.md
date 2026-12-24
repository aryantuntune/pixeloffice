# Planning network rules

The [floor sync operator guide](SSID-FLOOR-SYNC.md) covers setup, consent, migration, transport and recovery. These notes describe how to select rules for a site.

A browser-only deployment can classify an IPv4 network on request. Ask the network team whether the backend actually sees a distinct subnet for each floor. A shared public gateway or a VPN can collapse them. Use `OFFICE_CIDRS` for a known office range without enough information to identify a floor. If remote users can appear in the same range, omit that network and offer manual navigation.

For independent Wi-Fi names on a shared subnet, use an explicitly paired helper. When the same name spans several floors it cannot distinguish them. A changed physical reading can affect just one consenting browser tab. An existing building may have different IDs from the example below.

## Existing deployment migration

The previous site-specific matching rules are no longer defaults. An existing operator using those names and the original three floor IDs can explicitly configure the following mapping.

```dotenv
SSID_FLOOR_MAP=KALVIUMGF=ground,KALVIUM1F=floor-1,KALVIUM2F=floor-2
```

Validate the floor IDs after a layout change. Test with synthetic values on a private instance. Never collect staff network lists, movement logs or attendance records to infer these rules.
