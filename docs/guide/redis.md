# Redis

The Redis workspace groups keys into a tree by their `:` separators and shows each key's type, TTL and value.

![A sorted set](/screenshots/redis-sorted-set.png)

## Browse and edit keys

- **Key tree:** keys are scanned with `SCAN`, never `KEYS`, and grouped by namespace. Pick the database from the database picker.
- **Values:** strings, hashes, lists, sets, sorted sets and streams each have their own view. On a connection that can write, edit them in place, add members, change or remove the expiry, rename the key (never over an existing one) or delete it.
- **Command:** a command tab runs any Redis command. [Destructive commands](./production-safety#confirmation-for-destructive-statements) ask for confirmation first.

## Streams and live views

![A stream](/screenshots/redis-stream.png)

| Live view | What it shows |
|---|---|
| Stream tail | New entries in a stream as they arrive |
| Pub/Sub | Messages on the channels or patterns you subscribe to |
| Key watch | Changes to keys, from keyspace notifications (the server needs `notify-keyspace-events` set) |

![Live tail of a stream](/screenshots/redis-live-tail.png)

## Server information

The [overview tab](./overview) shows memory, clients, keyspace, and the slow log.

![Redis overview](/screenshots/redis-overview.png)
