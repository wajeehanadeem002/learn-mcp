-- Better Auth's rate-limit counters, kept in D1 so every Worker isolate sees
-- the same counts. Generated with `npx auth generate` after setting
-- rateLimit.storage to "database" in src/auth/create-auth.ts.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
