# Optional media and image retrieval workloads

Use Python 3.10 or later from the InferBench repository. The media CLI uses the Python standard library and runs independently of the Rust executable and Studio. Bring a compatible endpoint and local assets you have approved for that endpoint. Keep manifests and assets in a local, untracked directory.

## Preview and run

Save this manifest as `local/media/transcription.json`, with `sample.wav` beside it. Set `audio_seconds` to the source clip's actual duration. `transcript` is optional.

```json
{
  "kind": "transcription",
  "model": "replace-with-model-id",
  "concurrency": 1,
  "cases": [
    {"audio": "sample.wav", "audio_seconds": 5.2, "transcript": "expected words"}
  ]
}
```

Preview reads and validates the complete manifest and its assets locally. Review `operations`, `request_body_bytes`, `max_requests`, concurrency, and timeouts. Each operation is one case, which can include several queries or video status requests.

```powershell
python -B -m integrations.media preview local/media/transcription.json
python -B -m integrations.media run local/media/transcription.json --base-url http://127.0.0.1:8000/v1 --operations 1 --max-requests 1
```

Set `--operations` to the preview's operation count and `--max-requests` to at least its maximum request count. Set `--base-url` to your endpoint before execution. The CLI accepts HTTPS and loopback HTTP. The base path is prepended to the fixed routes below. For a service that requires a bearer token, add `--api-key-env YOUR_EXISTING_VARIABLE` with the name of an environment variable containing the token. Run returns a JSON report and exits with status `1` if any case failed. Redirect stdout to a local JSON file to keep the report.

## Generate synthetic workloads offline

Use `synthesize` to create a `manifest.json` and any required PNG or silent WAV fixtures in a new directory. It prints the manifest path and preview without requiring an endpoint. Supply the same seed and options to reproduce the workload. Transcription fixtures measure timing and audio throughput. Vision fixtures include an answer for the largest region's color.

```powershell
python -B -m integrations.media synthesize local/speech-fixtures --kind transcription --model local-speech --cases 12 --seed 42 --audio-ms 250 --audio-ms 1500
python -B -m integrations.media synthesize local/image-fixtures --kind image_retrieval --model local-index --cases 12 --seed 42 --image-size 64x64 --image-size 256x192 --batch-size 1 --batch-size 8
```

Repeat `--image-size`, `--audio-ms`, or `--batch-size` to select from up to 16 choices. Each entry has equal probability, so repeated entries give that value more weight. Image dimensions range from 8 to 1024 pixels per side, WAV durations from 20 to 5,000 milliseconds, and batch sizes from 1 to 16 queries. Use up to 100 cases and up to 16 concurrent operations. Image generation uses the selected dimensions as requested output sizes. Choose sizes your endpoint accepts.

For retrieval, select `--retrieval-mode image`, `text`, or `mixed`. Mixed batches alternate between the two query types across the workload. The generated `retrieval-corpus.json` lists the ID, PNG asset, and color caption for each synthetic reference. Load those documents into the retrieval service's index before running the benchmark. The generator only writes local files.

## Workloads and endpoint formats

| `kind` | Case fields | Wire format |
| --- | --- | --- |
| `transcription` | `audio` (WAV or MP3), `audio_seconds`, optional `transcript` | `POST /audio/transcriptions` with multipart `model`, `file`, and `response_format=json`. Expects `{"text":"..."}`. |
| `vision` | `image`, `prompt`, optional `answer` and either `max_tokens` or `max_completion_tokens` | `POST /chat/completions` with text and an inline `image_url` data URL in a non-streaming chat message. Expects `choices[0].message.content` as text. Default output limit is `max_tokens: 256`. |
| `image_generation` | `prompt`, optional `size`, `n`, `response_format` | `POST /images/generations` with JSON. Each `data` entry supplies `b64_json` for a PNG, JPEG, or WebP, or positive integer `width` and `height` metadata. Set `response_format` to `b64_json` for servers that require it. |
| `image_edit` | `image`, `prompt`, optional PNG `mask`, `size`, `n`, `response_format` | `POST /images/edits` with multipart fields. Uses the same response shape as image generation. |
| `video_generation` | `prompt`, optional `image`, `seconds`, `size` | `POST /videos` with multipart fields, including `input_reference` when an image is supplied. The response supplies `status` and a job `id` for pending jobs. `GET /videos/{id}` polls pending jobs. A completed reply may include `frames` and `duration_seconds` or `seconds`. |
| `image_retrieval` | `queries`, each with `text` or `image` and a `relevant` array of document IDs | `POST /image-retrieval` with the JSON contract below. |

The transcription, vision, image, and video routes implement the listed OpenAI-style request and response shapes. Check which shapes your endpoint accepts. Image inputs are PNG, JPEG, or WebP. Local images are attached as bytes in multipart or as inline data URLs. Image dimensions come from the returned image header or dimension metadata. The client leaves any result URLs unread. An image response containing only URLs fails that case. Video jobs succeed after a reply with `status: "completed"`. Pending statuses accepted for polling are `queued`, `pending`, `in_progress`, `processing`, and `running`. Video duration and frame throughput depend on metadata reported by the server. Jobs still pending when the local budget is exhausted may continue on the server.

### Image retrieval contract

Use an endpoint with an existing image index and a JSON batch route. Set top-level `top_k` to the ranking depth, which defaults to 10. A case can contain up to 64 queries. Include the expected relevant IDs for each query in your local manifest.

```json
{
  "kind": "image_retrieval",
  "model": "my-image-index",
  "top_k": 3,
  "cases": [
    {"queries": [
      {"text": "brown hiking boot", "relevant": ["boot-42", "boot-75"]},
      {"image": "example.png", "relevant": ["boot-42"]}
    ]}
  ]
}
```

InferBench sends `model`, `top_k`, and `queries`. Each query is either `{"text":"..."}` or `{"image_url":"data:image/png;base64,..."}`. The endpoint returns one ordered array of string document IDs per query in the same order, for example `{"rankings":[["boot-42","boot-19"],["boot-42"]]}`. A query with no matches returns an empty inner array. InferBench retains relevance labels locally. The route is a documented integration contract for image search services exposing this batch format.

## Limits and metrics

- The manifest supports up to 10,000 cases and 50,000 total HTTP attempts. Concurrency defaults to 1 and is limited to the case count, 16 for image generation and editing, and 256 elsewhere. The CLI caps the manifest at 1 MiB, each asset at 16 MiB, each request body at 24 MiB, and combined request bodies at 128 MiB. It accepts up to 32 MiB per image generation or editing reply and 2 MiB per other reply. Every asset must resolve inside the manifest directory.
- `request_timeout_seconds` defaults to 30 and caps individual socket waits. `operation_deadline_seconds` defaults to 30, or 120 for video, and stops additional requests when the operation's time budget is spent. For video, `max_polls` defaults to 30 and `poll_interval_seconds` defaults to 2. A video case budgets one POST plus up to `max_polls` GETs. The client connects directly to the chosen endpoint and has no automatic retries or redirects.
- Reports include latency per case, successes, failures, and actual attempted HTTP requests. Successful throughput uses elapsed workload wall time. Transcription reports audio seconds per second, real-time factor, and optional word error rate using case-sensitive whitespace tokenization with a 4,096-word grading limit. Vision reports exact-match rate for successful cases with an answer after trimming leading and trailing whitespace. Image operations report images and pixels per second. Video reports completed videos per second, plus frames and video seconds per second when all successful videos provide the corresponding metadata. Retrieval reports queries per second and mean recall at K across successful queries.
- Reports contain timings, counts, routes, and scores. Prompts, reference text, generated text, filenames, ranking IDs, media bytes, credentials, job IDs, and provider error bodies stay out of reports. Retained metrics are separate from Studio history and profile limits.

The `integrations.media.Workload` Python API remains available for callers with a trusted synchronous SDK adapter. Use `python -B -m unittest integrations.test_media integrations.test_media_http integrations.test_media_synth -v` to verify the workload harness, HTTP routes, and generator against local fixtures.
