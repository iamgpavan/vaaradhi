import { describe, expect, it } from "vitest";
import { isMongoUri, splitMongoUri } from "../mongoUri";

describe("MongoDB connection strings", () => {
  it("recognises both schemes only", () => {
    expect(isMongoUri("mongodb+srv://dev.example.net")).toBe(true);
    expect(isMongoUri(" mongodb://h:27017")).toBe(true);
    expect(isMongoUri("dev.example.net")).toBe(false);
    expect(isMongoUri("postgres://h")).toBe(false);
  });

  it("moves user and password out of the URI", () => {
    const u = splitMongoUri("mongodb+srv://svc-user:p%40ss%3Aw0rd@dev.example.net/app?retryWrites=true&w=majority");
    expect(u).toEqual({
      host: "mongodb+srv://dev.example.net/app?retryWrites=true&w=majority",
      username: "svc-user",
      password: "p@ss:w0rd",
      database: "app",
    });
  });

  it("leaves a credential-free URI alone", () => {
    expect(splitMongoUri("mongodb://h1:27017,h2:27017/?replicaSet=rs0")).toEqual({
      host: "mongodb://h1:27017,h2:27017/?replicaSet=rs0",
    });
  });

  it("handles a user without a password and an @ in the query", () => {
    expect(splitMongoUri("mongodb://admin@h/?appName=a@b")).toEqual({ host: "mongodb://h/?appName=a@b", username: "admin" });
  });
});
