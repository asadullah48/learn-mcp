# Sample sales policies (step 8)

Two fictional companies, so search by meaning can be tested per company:

- `company-a/`: a shared-tier company. Discounts up to **15%**.
- `company-b/`: a dedicated-tier company. Discounts up to **10%** (stricter on purpose).

Each file is one document. The first line (`# Title`) is its title, the file
name is its id, and every numbered line is one rule: one searchable passage.
Load them with `npm run embed -- <org-id> a` (or `b`, see NOTES.md).
