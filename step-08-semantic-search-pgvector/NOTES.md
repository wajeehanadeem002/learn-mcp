**Live MCP URL:** https://learn-mcp-step-08.wajeeha-mcp.workers.dev/mcp

# Step 08 notes: search by meaning with pgvector

## What I built

- **Tables:** `policy_documents` and `policy_passages` (one passage per numbered rule, `embedding vector(1024)`), with the company in every key and forced row-level security like step 6. Products got a description, a description embedding and a product code (`sku`).
- **Embeddings:** `bge-m3` on Workers AI (1,024 numbers per vector) through the `AI` binding. `embed()` fails loudly if any vector is not 1,024 numbers. A deterministic test embedder is used in tests, so tests need no network.
- **Tools:** `search_sales_policy` (cites document and line, or abstains), `find_products` (hybrid: meaning plus words, so product codes are found too) and `add_policy_document` (admin only, replaces a document in one transaction).
- **`npm run embed`:** splits each policy into one passage per rule, embeds it and loads it into the company's own database (a dedicated company's policies go only to its own database).
- **Tenant isolation:** a test proves one company's search never returns another company's passage. Every search filters by the company from the token, runs under row-level security, and the dedicated company has its own database.
- **Tests:** full suite 323 of 324 passed; the one failure was a Neon connection timeout, and that file passed 14 of 14 when rerun.

## Retrieval results (evals/retrieval.json)

- Twelve questions, six per company (five answered, one off-topic each).
- With the real model (bge-m3): **found in the top three 10/10**, **correct abstentions 2/2**.
- **Threshold: 0.55.** The highest off-topic score was 0.492 and the lowest correct answer was 0.614, so 0.55 sits in the middle.
- `npm test` runs the question set with the test embedder and fails if either number drops below its floor (7/10 and 2/2).
- Product codes: search by meaning found 0/3 codes, words found 3/3, merged (hybrid) found 3/3 codes and 3/3 plain-word questions, so `find_products` uses hybrid search.

## Index and cost

- At this step's size (15 passages per company) Postgres does not use the vector index; reading the company's rows takes about 0.2 ms.
- At 10,000 passages for one company, the HNSW index cut the search from 57.5 ms to 1.9 ms. It starts to matter at thousands of passages per company.
- Storage: about 13 MB per 1,000 passages (table plus HNSW index).
- Workers AI: about 32 neurons per 1,000 passages, well inside the 10,000 free neurons a day.

## Testing in the clients

- **Claude (claude.ai)**, with two test users:
  - **Company A (shared tier, alpha policies):** an opened-box return question was answered with **Returns, line 5** (`claude.png`). "How many days of annual leave do I get?" **abstained** (`claude-abstain.png`). "Something to brighten up a dark reading corner" found the Floor Lamp and Desk Lamp. The new-customer discount question gave **15% (Discounts, line 4)**.
  - **Company B (dedicated tier, beta policies):** the same discount question gave **10% (Discounts, line 4)** (`claude-company-b.png`). Each company got only its own rule.
  - A longer version of the return question ("a box of desk lamps… do we charge anything?") missed Returns line 5 and returned weaker rules. Claude said the policy didn't settle it instead of guessing.
- **ChatGPT:** not tested. I don't have my own ChatGPT account yet.

## Project defence

Video: not recorded yet.

## Practice questions

Practice: not attempted yet (optional, not part of the submission checklist).

## Reflection

- **What I learned:** Search by meaning turns text into lists of numbers, and a threshold lets the server say "not covered" instead of giving a confident wrong answer. The question and the passages must use the same model.
- **What was hard and how I got past it:** A long question with extra words missed the right rule. I learned that the wording changes the score, and a simpler question found the right rule.
- **What I will learn next on my own:** I want to learn how to make search better for long questions, and test with ChatGPT when I have my own account.