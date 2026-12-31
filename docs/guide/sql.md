# PostgreSQL, MySQL and SQLite

The three SQL engines share one workspace: a schema tree on the left, and tabs for tables, queries, diagrams and the overview.

## Browse a table

Open a table from the tree, or press **⌘P** to find one by name. The grid loads rows a page at a time, and sorting runs on the server.

![A PostgreSQL table](/screenshots/postgres-table.png)

- **Filter bar:** add conditions per column; they run as a `WHERE` clause on the server.
- **Structure:** columns, types, defaults, constraints, indexes and the tables that reference this one.
- **Row details:** press **⌘I** to open the selected row in a side panel. See [Row details](#row-details).
- **Follow foreign keys:** foreign key cells are underlined. Right-click one and choose **Open … where …** to open the referenced row, or choose **Rows in …** on any cell to see the rows that reference this one. The menu lists the first 12 referencing tables; when there are more, **More…** opens a searchable list of all of them. The table opens filtered to the key; clear the filter to see all rows.
- **Columns:** the **Columns** button (or **Hide column** in a header's right-click menu) hides columns and changes their order. The layout lasts while the app runs and is not saved. Copy uses the columns on screen; **Export all** and row details include every column.
- **Sorting:** rows with equal values in the sorted column are ordered by the primary key, so each row appears on exactly one page. Without a primary key, their order can change between pages.
- **Row count:** an unfiltered table shows the planner's estimate (`~`). Click it to count the rows exactly.

![The filter bar](/screenshots/postgres-filter.png)

## Row details

The side panel shows every field of the selected row. Drag its left edge to make it wider; on a table with more than 8 columns, type in **Filter fields** (⌘F) to find one. **⌥↑** and **⌥↓** move to the previous and next row.

- **JSON** is indented. The header says what is inside, such as `{12 keys}` or `[40]`.
- **Expand** (the arrows button, or double-click a long value) opens the value in a large view. JSON can be read as a **Tree** or as **Text**; search highlights keys and values and opens the branches that hold them (↵ and ⇧↵ move between hits). Each tree node can copy its path as SQL, for example `detail->'request'->>'applicationId'` in PostgreSQL or `JSON_EXTRACT(detail, '$.request.applicationId')` in MySQL. On a writable connection, edit in Text and **Apply** (⌘↵); invalid JSON is refused.
- **Values over 10 KB** arrive cut at 10 KB. In a table tab, **Load full value** reads the whole value by primary key; it can then be viewed and edited in full. A query result says where to load it instead.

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

**Explain** shows the plan without running the statement. On read-only connections, the menu beside it can also run the statement and show real timings (`EXPLAIN ANALYZE`); this is not offered for SQLite.

PostgreSQL plans open as a tree. The bar is the step's own share of the work, without the steps below it: cost for a plain plan, time for real timings. Click a step for its conditions and other details, or switch to **Text** for PostgreSQL's own output. Highlighted notes mark steps worth a look, such as one that reads 100,000 rows to keep 40. Shares are worked out from rounded averages, so read small differences loosely, most of all in parallel plans.

![EXPLAIN output](/screenshots/postgres-explain.png)

## Edit data

On a connection that can write, double-click a cell or press **↵** to edit it. You can also set NULL, add, duplicate and delete rows. Changes are staged, not sent. **Review SQL** shows the statements that will run; **Save** (or **⌘S**) runs them together in one transaction. Deleting rows always shows the review first.

![A staged edit](/screenshots/postgres-edit.png)

![Reviewing the SQL before saving](/screenshots/postgres-edit-review.png)

## Import and export

- **Copy:** copy a cell, a row, or all rows as TSV, CSV, JSON, Markdown or SQL `INSERT` statements from the grid's menu.
- **Export all:** streams a whole table or result to a CSV file, a JSON array, SQL `INSERT` statements or a Markdown table, without loading it into memory.
- **SQL INSERT:** one statement per 100 rows, table and column names quoted for the engine, every value a string literal (the database converts it to the column's type) and NULL as `NULL`. In MySQL and SQLite, binary values are written as hexadecimal text, which the database does not convert back to bytes. A table export inserts into that table; a query result inserts into `query_result`, so rename it before running the file. An export stops, and says so, past 10 million rows or 2 GiB.
- **Import:** loads a CSV (comma, semicolon, tab or pipe separated) or JSON file into a table, with a column mapping step. Import is disabled on read-only connections.

## Schema diagram

The diagram tab draws the tables of a schema and their foreign keys. Click a table to focus on it and its neighbours. Export the diagram as SVG or PNG.

![Schema diagram](/screenshots/postgres-diagram.png)
