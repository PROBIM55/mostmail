CREATE TABLE address_book_contacts (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    email TEXT NOT NULL COLLATE NOCASE,
    name TEXT,
    folded TEXT NOT NULL,
    PRIMARY KEY(account_id, email)
);
