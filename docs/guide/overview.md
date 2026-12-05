# Overview tab

Every connection has an overview tab: a snapshot of the server taken when you open or refresh it. It is not a monitor and does not poll in the background.

![PostgreSQL overview](/screenshots/postgres-overview.png)

| Engine | Shows |
|---|---|
| PostgreSQL | Version, uptime, connections, cache hit ratio, database size, largest tables, active queries, index hints |
| MySQL / MariaDB | Version, uptime, connections, buffer pool hit ratio, largest tables, active queries, index hints |
| SQLite | Version, file size, free space, journal mode, largest tables, index hints |
| Redis | Version, mode, uptime, memory, eviction policy, hit ratio, clients, keyspace, key namespaces, biggest keys, slow commands |
| MongoDB | Version, role, uptime, connections, storage engine, cache used, databases, largest collections, active operations, index hints |

Index hints point at indexes that look unused or duplicate another index. On a connection that can write, you can stop an active query or operation from the overview. Check them before dropping anything: statistics reset when the server restarts.

Table sizes on MySQL come from the server's estimates, which stay at 0 until the table has been analysed (`ANALYZE TABLE`).

![MySQL overview](/screenshots/mysql-overview.png)
