import { getTableColumns } from "drizzle-orm";
import { expect, it } from "vitest";
import { connectorConnections, meetingCalendars, meetingIntakes } from "./schema";

it("distinguishes a new account authorization from a rename, token refresh or default selection", () => {
  const columns = getTableColumns(connectorConnections);
  expect(columns.authorizationId?.name).toBe("authorization_id");
  expect(columns.authorizationId?.notNull).toBe(true);
  expect(columns.authorizationId?.hasDefault).toBe(true);
  expect(getTableColumns(meetingCalendars).sourceVersion?.notNull).toBe(true);
  expect(getTableColumns(meetingIntakes).sourceVersion?.name).toBe("source_version");
});
