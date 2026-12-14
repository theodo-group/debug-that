import Database from "better-sqlite3";

const db = new Database(":memory:");
db.exec("CREATE TABLE users (id INTEGER, name TEXT)");

// A Discord-style snowflake id.
const id = 9007199254740993n;
db.prepare("INSERT INTO users VALUES (?, 'Alice')").run(id);

const user = db.prepare("SELECT id FROM users").get();
console.log("stored   ", id);
console.log("retrieved", user.id);
