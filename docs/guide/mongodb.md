# MongoDB

The MongoDB workspace lists databases and collections on the left and opens each collection in a tab with three views of the same documents.

## Views

| View | Use it for |
|---|---|
| Table | Scanning many documents; nested fields become columns |
| JSON | Reading whole documents as Extended JSON |
| Tree | Expanding deeply nested documents and arrays |

![Table view](/screenshots/mongo-table.png)

![JSON view](/screenshots/mongo-json.png)

![Tree view](/screenshots/mongo-tree.png)

## Query, aggregate and edit

- **Filter:** type a filter, sort and projection; they run on the server.
- **Aggregation builder:** build a pipeline stage by stage, turn stages on and off, and preview the output of each stage.
- **Schema and indexes:** sample a collection to see its fields, their types and how often they are present; list its indexes.
- **Editing:** on a connection that can write, edit a document in place or in a JSON editor, insert, duplicate and delete documents. Import loads a JSON file into a collection, and **Export all** streams a collection to a JSON file.

## Schema diagram

The diagram infers relationships between collections from fields that hold another collection's `_id`.

![Collection diagram](/screenshots/mongo-diagram.png)
