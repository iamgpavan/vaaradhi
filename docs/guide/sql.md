# PostgreSQL, MySQL and SQLite

The three SQL engines share one workspace: a schema tree on the left, and tabs for tables, queries, diagrams and the overview.

## Browse a table

Open a table from the tree, or press **⌘P** to find one by name. The grid loads rows a page at a time, and sorting runs on the server.

![A PostgreSQL table](/screenshots/postgres-table.png)

- **Filter bar:** add conditions per column; they run as a `WHERE` clause on the server.
- **Structure:** columns, types, defaults, constraints, indexes and the tables that reference this one.
- **Row details:** press **⌘I** to open the selected row in a side panel.

![The filter bar](/screenshots/postgres-filter.png)

## Run queries

Press **⌘T** for a query tab. The editor highlights SQL and completes table and column names from the schema.

![A query and its results](/screenshots/postgres-query.png)

| Action | Shortcut |
|---|---|
| Run the statement under the cursor, or the selection | ⌘↵ |
| Run all statements | ⌘⇧↵ |
| Explain | ⌘E |
| Cancel a running query | ⌘. |
| Format SQL | ⌘⇧F |

A run with several statements shows one result per statement. Queries can take parameters, filled in a bar above the results. A query result holds at most 50,000 rows; use **Export all** for more. Past queries are kept in the encrypted history for 30 days, and you can save queries you reuse.

![EXPLAIN output](/screenshots/postgres-explain.png)

## Edit data

On a connection that can write, double-click a cell or press **↵** to edit it. You can also set NULL, add, duplicate and delete rows. Changes are staged, not sent. **Review SQL** shows the statements that will run; **Save** (or **⌘S**) runs them together in one transaction. Deleting rows always shows the review first.

![A staged edit](/screenshots/postgres-edit.png)

![Reviewing the SQL before saving](/screenshots/postgres-edit-review.png)

## Import and export

- **Copy:** copy a cell, a row, or all rows as TSV, CSV, JSON or Markdown from the grid's menu.
- **Export all:** streams a whole table or result to a CSV file or a JSON array, without loading it into memory. An export stops, and says so, past 10 million rows or 2 GiB.
- **Import:** loads a CSV (comma, semicolon, tab or pipe separated) or JSON file into a table, with a column mapping step. Import is disabled on read-only connections.

## Schema diagram

The diagram tab draws the tables of a schema and their foreign keys. Click a table to focus on it and its neighbours. Export the diagram as SVG or PNG.

![Schema diagram](/screenshots/postgres-diagram.png)
