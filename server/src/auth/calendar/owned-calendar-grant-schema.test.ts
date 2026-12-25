import { describe, expect, it, vi } from "vitest";
import type { AuthorityQueries, AuthorityTransactions } from "../authority/office-authority.repository";
import { inspectOwnedCalendarGrantSchema } from "./owned-calendar-grant-schema";

const row = { database_oid:"1",role_oid:"2",schema_oid:"3",grant_oid:"4",
  authority_oid:"5",primary_oid:"6",connected_index_oid:"7",server_version_num:"160012",compatible:true };
function fixture(...results: unknown[]) {
  const query = vi.fn(async () => results.shift());
  const tx: AuthorityTransactions = { transaction: operate => operate({query:query as AuthorityQueries["query"]}) };
  return { tx,query };
}
describe("read-only grant schema attestation",()=>{
  it("requires two exact persistent catalog observations without reading grant data",async()=>{
    const {tx,query}=fixture({rows:[row]},{rows:[row]});
    expect(await inspectOwnedCalendarGrantSchema(tx,"office_fixture")).toEqual({ready:true});
    expect(query).toHaveBeenCalledTimes(2);
    for(const call of query.mock.calls as unknown as [string,unknown[]][]) {
      expect(call[0]).toMatch(/^\s*WITH target AS/);
      expect(call[0]).toContain("pg_catalog.current_setting('server_version_num')");
      expect(call[0]).toContain("pg_catalog.pg_constraint");
      expect(call[0]).toContain("pg_catalog.pg_trigger");
      expect(call[0]).toContain("pg_catalog.pg_index");
      expect(call[0]).toContain("pg_catalog.pg_get_expr");
      expect(call[0]).not.toMatch(/\b(UPDATE|INSERT|DELETE|CREATE|ALTER|DROP)\s+(?:TABLE|INTO|FROM|office_)/i);
      expect(call[1][0]).toBe("office_fixture");
      expect(call[1][1]).toHaveLength(10);
    }
  });
  it.each(["public","pg_temp","information_schema","x.y","",'"office"'])("rejects unauthorized schema spelling %s before any query",async schema=>{
    const {tx,query}=fixture();
    expect(await inspectOwnedCalendarGrantSchema(tx,schema)).toEqual({ready:false,reason:"invalid-schema"});
    expect(query).not.toHaveBeenCalled();
  });
  it.each([null,{}, {rows:{}},{rows:{0:row,length:1}},{rows:[]},{rows:[null]},{rows:[row,row]},
    {rows:[{...row,grant_oid:"0"}]},{rows:[{...row,grant_oid:"4294967296"}]},
    {rows:[{...row,compatible:1}]},{rows:[{...row,compatible:false}]}])("rejects malformed or incompatible catalog evidence",async evidence=>{
    const {tx}=fixture(evidence);
    expect(await inspectOwnedCalendarGrantSchema(tx,"office_fixture")).toEqual({ready:false,reason:"catalog-mismatch"});
  });
  it.each([undefined,null,"150009","170001","16","0160012","160012.0",160012,"160012\n","not-numeric"])("rejects noncanonical or non-PG16 server version",async version=>{
    const {tx}=fixture({rows:[{...row,server_version_num:version}]});
    expect(await inspectOwnedCalendarGrantSchema(tx,"office_fixture")).toEqual({ready:false,reason:"catalog-mismatch"});
  });
  it("rejects even a different PG16 minor version between the exact catalog observations",async()=>{
    const {tx}=fixture({rows:[row]},{rows:[{...row,server_version_num:"160013"}]});
    expect(await inspectOwnedCalendarGrantSchema(tx,"office_fixture")).toEqual({ready:false,reason:"catalog-mismatch"});
  });
  it("rejects a changed authority, grant or index identity between observations",async()=>{
    for(const key of ["authority_oid","grant_oid","primary_oid","connected_index_oid","database_oid","role_oid","schema_oid"]){
      const {tx}=fixture({rows:[row]},{rows:[{...row,[key]:"9"}]});
      expect(await inspectOwnedCalendarGrantSchema(tx,"office_fixture")).toEqual({ready:false,reason:"catalog-mismatch"});
    }
  });
  it("fails closed without exposing query errors",async()=>{
    const tx:AuthorityTransactions={transaction:async()=>{throw Error("synthetic-private-storage-detail");}};
    expect(await inspectOwnedCalendarGrantSchema(tx,"office_fixture")).toEqual({ready:false,reason:"unavailable"});
  });
});
