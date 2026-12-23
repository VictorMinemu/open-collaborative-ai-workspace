import { getTableColumns, getTableName } from "drizzle-orm";
import { getTableConfig } from "drizzle-orm/pg-core";
import { expect, it } from "vitest";
import { connectorAccounts, meetingCalendars, meetingIntakes } from "./schema";

it("distinguishes a new account authorization from a rename, token refresh or default selection", () => {
  const columns = getTableColumns(connectorAccounts);
  expect(columns.authorizationId?.name).toBe("authorization_id");
  expect(columns.authorizationId?.notNull).toBe(true);
  expect(columns.authorizationId?.hasDefault).toBe(true);
  expect(getTableColumns(meetingCalendars).sourceVersion?.notNull).toBe(true);
  expect(getTableColumns(meetingIntakes).sourceVersion?.name).toBe("source_version");
});

it("binds meeting selections to a member's own account in connector_accounts (07.40, ids preserved)", () => {
  for (const [table, name] of [
    [meetingIntakes, "meeting_intakes_account_fk"],
    [meetingCalendars, "meeting_calendars_account_fk"],
  ] as const) {
    const fk = getTableConfig(table).foreignKeys.find((f) => f.getName() === name);
    expect(fk, name).toBeDefined();
    const ref = fk?.reference();
    expect(getTableName(ref?.foreignTable ?? table), name).toBe("connector_accounts");
    expect(
      ref?.columns.map((c) => c.name),
      name,
    ).toEqual(["organization_id", "owner_user_id", "server_id", "connection_id"]);
    expect(
      ref?.foreignColumns.map((c) => c.name),
      name,
    ).toEqual(["organization_id", "owner_user_id", "server_id", "id"]);
    expect(fk?.onDelete, name).toBe("cascade");
  }
});
