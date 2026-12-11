# Samantha

Care GP Stage 3 practical assessment. This MVP gives GP receptionists a queue for incoming documents, extracts filing metadata and imports reviewed documents into the Samantha workspace.

**Live demo** · [Open Samantha on Vercel](https://samantha-yuntianhe2abc.vercel.app/)

## Run locally

Use Node.js 22 (recommended) and npm. Run the commands from the repository root.

```powershell
npm ci
Copy-Item api/.env.example api/.env
Copy-Item ui/.env.example ui/.env.local
```

Set `OPENAI_API_KEY`, `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT`, and `AZURE_DOCUMENT_INTELLIGENCE_KEY` in `api/.env`. Manual review is available without extraction credentials.

```powershell
# Terminal 1
npm run dev:api

# Terminal 2
npm run dev:ui
```

Open [Samantha](http://localhost:3000). The API health check is [GET /health](http://localhost:4000/health). Local PostgreSQL tables use PGlite in `api/.samantha/postgres`. Original files are kept separately under `api/.samantha`, keyed by document UUID. Set `SAMANTHA_DATA_DIR` to use a separate directory. Existing local workspaces are imported from their legacy JSON snapshot on first database startup.

Set `SAMANTHA_EXTRACTION_DEBUG=true` in `api/.env` to print one summary of the eight filing fields per completed extraction. Clicking **Report date** or **Contact of source** logs only that field's location result and any matching snippet. Restart the backend after changing the flag. The same flag controls these logs in ECS.

## Document workflow

1. Click **Upload documents** to submit PDFs, DOCX files, JPEGs or PNGs. Each upload accepts up to eight files, with a 12 MB limit per file.
2. Check the original beside the filing form. The system suggests a patient match when the extracted name and date of birth identify exactly one record. For a manual patient match, enter the matching date of birth and how you confirmed the identity.
3. Use **Approve** to approve and file one document immediately. Use **Auto Bulk Import** to file all documents that meet the **Verified** criteria. The API checks eligibility again, and incomplete or ambiguous items stay in the queue.
4. Open **Filed documents** to see the filing receipt and audit activity.
5. Select multiple unapproved PDFs to merge them, or split a PDF into page groups using its preview toolbar. Derived PDFs enter the extraction queue. Their originals are available in **Recycle bin**. Set a storage folder at upload or from the queue to apply it to a batch.

The form shows the eight fields in Resource 1, including Contact of source for the organisation or contact that supplied the document. Use the search icon next to Patient name to filter the directory. DOB supports patient verification and the manual verification inputs appear when overriding a match. The GP field refers to the receiving practice doctor. Categories determine the inbox, while receptionists can override the suggested storage folder. The category defaults in `api/src/domain.ts` are MVP assumptions for clinic review.

For clinical reports, verification requires a valid report date and an identifiable source. New patient and MyHealth registration forms may leave these fields blank. A general Form may omit them when extraction or the reviewer identifies it as a patient-completed administrative information form.

### Patient and GP directory

The frontend loads directory records from the NestJS `GET /api/workspace` endpoint. In the evaluation workspace, the six fictional patients and three fictional GPs are separate from the assessment directory extracted from uploaded assessment documents. Assessment identities are marked as assessment data. They do not represent verification against a live practice's PMS.

Normal uploads populate document extraction fields. The explicit assessment import builds directory records and links the names, dates, roles and page references back to the source document. Patients are deduplicated by normalised name plus DOB. The initial document extraction and the assessment identity pass must agree on the name and a valid DOB. The import preserves the observed name when there is a missing, invalid or conflicting DOB, leaving the candidate unavailable for filing. GP name variants are deduplicated by normalised name. The filing suggestion prefers a receiving GP and uses a referring GP when there is no receiving GP. Multiple patient identities on one document require separate review. The API verifies an entered DOB against the selected directory record when the receptionist overrides a patient match.

### Database and document management

| Tables | Purpose |
| --- | --- |
| `patients` | Stable ID, name, date of birth, address, mobile number, other phone number, email and directory provenance. |
| `gp_users` | Stable ID, name, phone number, email and directory provenance. |
| `document_batches`, `documents` | Bulk upload membership, queue order and state, SHA-256, file size, and original storage key. |
| `document_extractions`, `document_identity_observations` | Versioned workspace content with source extraction and page-linked patient and GP evidence. |
| `filing_reviews`, `filing_receipts` | Approved patient and GP references, report date, category, inbox, storage folder and sandbox receipt. |
| `document_audit_events` | Chronological review, filing and document-operation history. |

An uploaded original is stored once per document record. Splitting or merging creates new queued documents and sends the input records to the recycle bin for restoration. The approval and filing workflow keeps the reviewed fields and filing receipts separate from the original extraction.

To prepare a fresh assessment workspace, first upload the exact authorised documents and let the queue finish. Run the identity collector with an OpenAI key, then restart the API to import the results by SHA-256:

```powershell
npm run build -w api
node api/scripts/collect-assessment-identities.mjs test-docs
```

The collector writes `api/.samantha/assessment-identities.json`. For a second run, use a separate data directory or explicitly archive the previous file first. The bootstrap importer leaves already-imported observations in place.

## Extraction and filing

- **Extraction**. PDFs and images use Azure Read OCR first. OpenAI receives the OCR text and returns filing metadata and verbatim evidence quotes using structured output. DOCX files use locally extracted text. For DOCX files containing only embedded scans, upload a PDF. A failed OCR pass can be retried or reviewed manually.
- **Source highlighting**. Document previews automatically mark patient details and the receiving or referring GP in separate colours. PDFs and images use locations saved during extraction, and DOCX previews mark the matching text. Opening a preview uses the saved results and, for older searchable PDFs, the current page's embedded text layer. Re-extract a pending review document to generate highlights for contact details.
- **Queue** state survives restart in local mode and with Supabase. The worker processes one document at a time. Approval checks record IDs and versions server-side, and filing retries return the same receipt. A detected multi-document source requires splitting or explicit receptionist confirmation.
- The import records the approved fields, receptionist, destination and receipt in Samantha. Connecting a live clinic requires Halo Connect partner access, practice setup and a verified Bp Premier document import contract. [Halo Connect](https://docs.haloconnect.io/) · [Best Practice bulk import](https://kb.bestpracticesoftware.com/bppremier/spectra/Clinical/PatientRecord/Scanning.htm)

## Verification

```powershell
npm run build
npm test
```

For a live extraction check, start a fresh API instance with Azure and OpenAI credentials and a separate `SAMANTHA_DATA_DIR`, then run the command below from the repository root. Optionally pass a directory of de-identified assessment attachments authorised for these services to include one PDF and one DOCX in the same check.

```powershell
node api/test/live-smoke.mjs
node api/test/live-smoke.mjs test-docs
```

The live check uploads a synthetic imaging report, checks the extraction and directory matches, then approves and files it via HTTP. It prints only status and field counts for the optional attachments. Set `SAMANTHA_TEST_URL` to use an API port other than 4000.

Run the browser regression with the web app already running and the API compiled. The workflow test starts an isolated API with external extraction disabled. Set `SAMANTHA_E2E_LOCAL_DOCS` to an absolute path to test with your local assessment documents.

```powershell
npx playwright install chromium
$env:SAMANTHA_E2E_LOCAL_DOCS = Join-Path (Get-Location) 'test-docs'
npm run test:e2e -w ui -- workflow.spec.ts
```

The assessment browser test processes files from `SAMANTHA_E2E_ASSESSMENT_DIR` through configured Azure OCR and OpenAI providers. Run it only against an authorised attachment set and a demo workspace. The test uploads each file and waits for the extraction queue to finish.

```powershell
$env:SAMANTHA_E2E_ASSESSMENT_DIR = Join-Path (Get-Location) 'test-docs'
npm run test:e2e -w ui -- assessment.spec.ts
```

## Deployment preparation

Vercel hosts Next.js. AWS ECS Fargate hosts the NestJS API and its queue worker behind an Application Load Balancer. With no custom API domain, CloudFront serves HTTPS on its AWS-assigned hostname and connects to the private load balancer through a VPC origin. API responses are not cached. Supabase provides PostgreSQL and staff authentication. A private S3 bucket stores original files and derived PDFs, including files in the recycle bin. The API authorises uploads and previews and accesses S3 through its ECS task role. CloudWatch collects application logs. The queue currently uses Supabase PostgreSQL and one long-running ECS task. This deployment does not require EC2 instances, Lambda functions, SQS or DynamoDB.

Use the Sydney region (`ap-southeast-2`) for AWS and the Supabase project. Prepare an AWS account with permission to provision the stack, a Supabase project, and a Vercel project linked to the GitHub repository. Configure DNS if using a custom API hostname. The repository's project code must be pushed before GitHub or Vercel can build it.

1. **Supabase**. Run the SQL migrations in `supabase/migrations` in order. They set up the relational workspace. Under **Authentication → Users**, create a staff user. From the SQL editor, assign the server-managed role to that user's UUID.

   ```sql
   update auth.users
   set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb)
     || '{"samantha_role":"receptionist"}'::jsonb
   where id = 'REPLACE_WITH_STAFF_USER_UUID';
   ```

2. **Vercel project**. Import the GitHub repository, set **Root Directory** to `ui` and framework preset to Next.js. Reserve the production URL to use as the backend's exact `vercel_origin`. Under **Settings → Environment Variables**, add `NEXT_PUBLIC_API_URL` with the HTTPS API origin, `NEXT_PUBLIC_SUPABASE_URL` with the Supabase project URL, and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` with the Supabase publishable key. Deploy the frontend after the API is healthy. [Vercel monorepos](https://vercel.com/docs/monorepos)
3. **AWS configuration**. In Secrets Manager, create a JSON secret with `OPENAI_API_KEY` and `SUPABASE_SECRET_KEY`. To enable Azure OCR, add `AZURE_DOCUMENT_INTELLIGENCE_ENDPOINT` and `AZURE_DOCUMENT_INTELLIGENCE_KEY` to the secret and set `enable_azure_ocr = true`. Reference the ARN in a local copy of `infra/deployment.tfvars.example`. Set the Supabase URL and Vercel origin. Leave `api_domain` empty to use CloudFront's HTTPS endpoint. For a custom hostname, set `api_domain` and supply a hosted zone ID if Route 53 manages the domain. Terraform then creates and validates the ACM certificate. For external DNS, set `certificate_arn` to an issued certificate for the API hostname in the AWS deployment region and add the API CNAME to Terraform's `api_dns_target` output after apply. An existing GitHub OIDC provider can be reused via `github_oidc_provider_arn`.
4. **Bootstrap ECR and GitHub Actions**. From `infra`, run the initial Terraform bootstrap against the GitHub role policy. It creates the ECR repository and scoped GitHub deploy role.

   ```sh
   terraform init
   terraform apply -var-file=deployment.tfvars -target=aws_iam_role_policy.github_deploy
   terraform output -raw github_deploy_role_arn
   ```

   Under **GitHub → Repository Settings → Environments**, create `aws-demo`. Set the environment variable `AWS_DEPLOY_ROLE_ARN` to that output and set `AWS_REGION` if you chose a different region. Run **Deploy Samantha API** with **Publish the first image** enabled. Copy the ECR image URI from the action summary to `image_uri` in `deployment.tfvars`.
5. **Apply and verify**. Run `terraform apply -var-file=deployment.tfvars` from `infra`. Terraform creates the ECS service, HTTPS endpoint, CloudWatch log group and private versioned S3 bucket. Use `terraform output -raw api_url` to check `/health`. Deploy the Vercel frontend and sign in with the staff account. Upload a synthetic file to verify extraction, preview and filing.
6. **Subsequent releases**. Run **Deploy Samantha API** with **Publish the first image** unchecked. Keep the extraction debug option enabled for the de-identified demo to send the same extraction and highlight logs as local development to `/ecs/samantha-api` in CloudWatch. Turn it off for live patient data. To apply changes to other ECS task settings such as CORS, run Terraform and update the service to the newly registered task definition. The deployment runs a single replica, using stop-before-start deployments to prevent simultaneous workers.

### Connect the local NestJS API to Supabase

In the Supabase project, get the Project URL and server secret from **Connect** or **Settings → API Keys**. Add them to the Git-ignored `api/.env` as `SUPABASE_URL` and `SUPABASE_SECRET_KEY`. Apply the SQL migrations in order to the target. A browser publishable key is needed only when enabling staff login. [Supabase API keys](https://supabase.com/docs/guides/getting-started/api-keys)

Use an empty project for the initial transfer. Stop the local API so the migration script can open its PGlite database. Check the local snapshot and document checksums, then migrate the rows to Supabase and restart the API.

```powershell
npm run build -w api
node api/scripts/migrate-workspace.mjs --verify-roundtrip
node api/scripts/migrate-workspace.mjs --apply --local-files
npm run dev:api
```

With `--local-files`, the same API machine continues serving originals from its existing file directory. Later, pause uploads and changes, set `S3_DOCUMENTS_BUCKET` and `AWS_REGION`, and run the migration script with `--copy-originals` to copy and verify those files against the Supabase records before restarting with S3. To migrate directly to Supabase and S3 in one step from PGlite, configure the bucket first and run `--apply`. Both S3 operations require an AWS session with get and put object permission on the target bucket.

Contact columns accept null when a directory value has not been supplied. OCR contact highlights support document review and do not update the practice directory. The review UI's directory endpoint returns only the identifiers and names needed for filing, plus patient DOB for verification.

If a Supabase project has removed `documents.batch_id` and the legacy workspace function can no longer run, the API uses the existing `documents`, `patients` and `gp_users` tables directly. In that layout, new filing details, receipts and activity live in `documents.metadata` alongside the document status. The API reads the current rows before returning or changing the queue.

## Research

Care GP describes inbound email, fax and scan intake, patient identifier checks and automated document allocation. Best Practice confirms the workflow includes receptionist review and delivery to the doctor’s inbox or patient’s file. This project covers uploaded documents, with an interface designed for this assessment. [Care GP Samantha](https://www.caregp.com.au/documents) · [Best Practice partner profile](https://bestpracticesoftware.com/partner-network/our-partners/care-gp/)

The supplied Loom was unavailable during research, so the assessment brief and public Bp Premier bulk import documentation informed the workflow. [Best Practice bulk import](https://kb.bestpracticesoftware.com/bppremier/spectra/Clinical/PatientRecord/Scanning.htm)
