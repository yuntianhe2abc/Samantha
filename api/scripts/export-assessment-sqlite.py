"""Export the assessment directory and linked document records from the local API."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3
import tempfile
from urllib.request import urlopen


SCHEMA = """
CREATE TABLE patients (id TEXT PRIMARY KEY, name TEXT NOT NULL, dob TEXT, source TEXT NOT NULL);
CREATE TABLE gp_users (id TEXT PRIMARY KEY, name TEXT NOT NULL, source TEXT NOT NULL);
CREATE TABLE document_batches (id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
CREATE TABLE documents (
    id TEXT PRIMARY KEY, batch_id TEXT NOT NULL REFERENCES document_batches(id),
    filename TEXT NOT NULL, mime_type TEXT NOT NULL, sha256 TEXT NOT NULL,
    byte_size INTEGER NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL
);
CREATE TABLE document_extractions (
    document_id TEXT PRIMARY KEY REFERENCES documents(id), method TEXT,
    patient_name TEXT, dob TEXT, report_date TEXT, subject TEXT, source TEXT,
    gp_name TEXT, category TEXT, notes TEXT, multiple_documents INTEGER
);
CREATE TABLE document_identity_observations (
    document_id TEXT NOT NULL REFERENCES documents(id), ordinal INTEGER NOT NULL,
    kind TEXT NOT NULL, patient_id TEXT REFERENCES patients(id), gp_id TEXT REFERENCES gp_users(id),
    observed_name TEXT NOT NULL, dob TEXT, gp_role TEXT, page_number INTEGER, dob_issue TEXT,
    PRIMARY KEY (document_id, ordinal)
);
CREATE TABLE filing_reviews (document_id TEXT PRIMARY KEY REFERENCES documents(id), fields_json TEXT NOT NULL);
CREATE TABLE filing_receipts (document_id TEXT PRIMARY KEY REFERENCES documents(id), receipt_json TEXT NOT NULL);
CREATE TABLE document_audit_events (
    document_id TEXT NOT NULL REFERENCES documents(id), ordinal INTEGER NOT NULL,
    occurred_at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
    PRIMARY KEY (document_id, ordinal)
);
"""


def fetch(endpoint):
    with urlopen("http://127.0.0.1:4000/api/" + endpoint, timeout=10) as response:
        return json.load(response)


def export(connection, directory, documents):
    connection.execute("PRAGMA foreign_keys = ON")
    connection.executescript(SCHEMA)
    connection.executemany(
        "INSERT INTO patients VALUES (?, ?, ?, ?)",
        ((p["id"], p["name"], p.get("dob"), p["source"])
         for p in directory["patients"] if p.get("source") == "assessment"),
    )
    connection.executemany(
        "INSERT INTO gp_users VALUES (?, ?, ?)",
        ((gp["id"], gp["name"], gp["source"])
         for gp in directory["doctors"] if gp.get("source") == "assessment"),
    )
    for doc in sorted(documents, key=lambda row: row["createdAt"]):
        key = doc["id"]
        connection.execute("INSERT OR IGNORE INTO document_batches VALUES (?, ?)", (doc["batchId"], doc["createdAt"]))
        connection.execute(
            "INSERT INTO documents VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (key, doc["batchId"], doc["name"], doc["mime"], doc["hash"], doc["size"], doc["createdAt"], doc["status"]),
        )
        if doc.get("extraction"):
            fields = doc["extraction"]
            connection.execute(
                "INSERT INTO document_extractions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (key, doc.get("extractionMethod"), *(fields.get(name) for name in (
                    "patientName", "dob", "reportDate", "subject", "source", "gpName",
                    "category", "notes", "multipleDocuments",
                ))),
            )
        connection.executemany(
            "INSERT INTO document_identity_observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ((key, position, row["kind"], row.get("patientId"), row.get("doctorId"),
              row["name"], row.get("dob"), row.get("role"), row.get("page"), row.get("dobIssue"))
             for position, row in enumerate(doc.get("identityObservations", []), start=1)),
        )
        for table, field in (("filing_reviews", "filing"), ("filing_receipts", "receipt")):
            if doc.get(field):
                connection.execute(f"INSERT INTO {table} VALUES (?, ?)", (key, json.dumps(doc[field], ensure_ascii=False)))
        connection.executemany(
            "INSERT INTO document_audit_events VALUES (?, ?, ?, ?, ?)",
            ((key, position, event["at"], event["actor"], event["action"])
             for position, event in enumerate(doc["activity"], start=1)),
        )
    connection.commit()
    assert connection.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    assert not connection.execute("PRAGMA foreign_key_check").fetchall()
    for table in ("patients", "gp_users", "documents", "document_extractions", "document_identity_observations"):
        print(f"{table}: {connection.execute(f'SELECT count(*) FROM {table}').fetchone()[0]}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="Destination SQLite file")
    output = parser.parse_args().output
    directory = fetch("workspace")
    documents = [doc for doc in fetch("documents") if doc.get("assessmentIdentityImported")]
    if not documents:
        raise RuntimeError("The local workspace has no imported assessment documents.")
    output.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=output.parent, suffix=".sqlite", delete=False) as file:
        pending = Path(file.name)
    try:
        with closing(sqlite3.connect(pending)) as connection:
            export(connection, directory, documents)
        os.replace(pending, output)
    finally:
        pending.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
