# Submission — Vantra ASE Assessment

Candidate name: Yasiru Edirimanna
Date: 03/12/2026

Fill in each section below. Short and clear beats long and polished — we'd
rather read three honest sentences than a page of padding.

---

## Task 1 — Environment fix

What was actually broken, and how did you find it?

What was broken: The app container crashed at startup with Cannot find module '/usr/src/app/dist/main.js', while mongo and redis ran fine.

How I diagnosed it: docker compose ps showed the app had exited with code 1, and docker compose logs app showed the error. The TypeScript build step had succeeded, so the build wasn't the problem. I listed the files inside the built image and found the compiled file at dist/src/main.js. The reason is that tsconfig.json uses rootDir: "./" and compiles both src/ and scripts/, so the output keeps the src/ folder. Git history shows this mismatch has existed since the first commit. Developers probably used npm run start:dev, which runs the TypeScript directly and hides the problem.

Fix: I changed the start script to node dist/src/main.js. I didn't change rootDir, because scripts/seed.ts also needs to compile.

Verified: I loaded the sample data, logged in, called every endpoint, and let the background job run. There were no crashes or memory problems.

---

## Task 2 — Regression fix

What was the original commit trying to fix, and how does your fix solve
VANTRA-441 without reintroducing that original problem?

What was broken: Vehicles that went offline, recovered, and went offline again within 6 hours never got a second alert, so ops missed real outages (VANTRA-441).

How I found it: I checked git log for the alerting code. Commit 3775723 changed the rule to "don't alert if there was any alert in the last 6 hours, even a closed one". It also deleted the test that would have caught this.

What the original commit was trying to fix: Too many alerts. Before it, a vehicle that stayed offline for hours got a new alert every 15 minutes for the same outage.

Fix: One alert per outage. The system only skips an alert if one was already raised after the vehicle's last reading. So a long outage still gets only one alert (no noise), but if the vehicle comes back and goes offline again, it gets a new alert (VANTRA-441 fixed).

Second issue found while testing: The sweep sometimes ran twice at the same time, which created duplicate alerts. I added a check so a new sweep is skipped if one is already running.

Verified: I wrote tests for each case. 4 of them fail on the old code, and all pass after the fix. I also tested it on the running app with real data: one new alert for the repeat outage, and no duplicates.

Limitations: The duplicate check only works with one server. If a vehicle really goes offline many times a day, it will alert each time. That is correct, but ops may want a daily limit later.

---

## Task 4 — Data investigation memo

What did you find wrong with the fleet/vehicle-count data? Quantify it where
you can (how many records, what fraction, what pattern) rather than just
describing it as "seems off." Separate what you're confident is a real
problem from what's just unusual.

How I investigated: I stopped the app so background jobs couldn't change data, re-seeded, and ran MongoDB queries (saved in scripts/investigation/) against 2,000 vehicles and 1,004,991 telemetry events.

Headline: The vehicle records are clean: 2,000 unique vehicles, all with telemetry, no unknown IDs. The count mismatch comes from how the dashboard counts:
- It shows all 2,000 vehicles to every user, but they belong to 4 fleets of 500. Users have no fleet field, so one fleet's dispatcher sees 4x their real fleet. This is also a data-isolation risk.
- All 2,000 are "active" and nothing ever changes that, yet 0 vehicles reported in the last hour.
I'd confirm with ops which number they see and for which fleet.

Real problems:
1. Mixed battery types: 40% of events (399,946) store battery as text ("87%"), the rest as numbers. Numeric queries skip the text values.
2. Duplicates: 4,991 exact duplicate events (0.5%) across 1,835 vehicles.
3. Missing fields: 0.49% of events have no location and 0.50% no battery. 9 vehicles' latest reading has no location, so they can't be shown on a map.
4. The hourly drift-correction job overwrites device timestamps on 83% of recent events, and crashes on events with no location.

Unusual, not clearly a problem:
- 49% of events have a device time later than the server receive time. Device clocks may be off, or the sample data is synthetic.
- 1.9% of events arrived out of order. This is normal on real networks.
- Vehicles report only every ~2.9 hours, so the whole fleet looks offline (15-minute threshold). Likely sample-data density.
- Battery never recharges: all vehicles are now at 22–28%, none below 15%. Likely a sample-data artifact, but it matters for Task 5.

---

## Task 5 — Ambiguous request handling

**Clarifying questions** — what would you actually ask Priya before building
this?

1. Thresholds: is 15% "urgent" and 30% "early warning" (two levels), or did 30% replace 15%? Today every vehicle in our data is at 22–28%, so a 30% alert would fire for the whole fleet straight away. Is that expected, or should "low" mean something else for these vehicles?
2. "Once a day" vs "every time" for pharma: does "every time" mean every reading (could be one alert per minute), or every time it gets worse? And if a standard vehicle goes from 30% to 15% in the same day, should that second, urgent alert still be sent?
3. Which vehicles are "top-tier pharma"? The system has no account or contract data, only fleet names. Is it whole fleets or specific vehicles, and who keeps that list?
4. Driver's phone: we have no driver records, phone numbers, or SMS/push service. Which channel (SMS, app push, WhatsApp), and how do we know which driver is in which vehicle?
5. Which battery: the vehicle's starter battery or the refrigeration unit's? The right thresholds differ a lot.

**Assumptions** — since you have to ship something without waiting for
answers, what did you assume? Be specific enough that someone reading this
could tell exactly what you built and why.

1. Two levels: below 30% is a warning, below 15% is critical.
2. Standard vehicles: at most one alert per level per vehicle per 24 hours. Getting worse (warning to critical) is always sent.
3. Pharma vehicles: marked with a new `priority` flag on the vehicle (default off). They have no daily limit and alert every time the battery drops at least 1 more point. Repeated identical readings (duplicates, a parked vehicle) do not re-alert.
4. Alerts are checked only when a new reading arrives, never by scanning old data, so shipping this doesn't fire 2,000 alerts for the fleet already below 30%.
5. A late-arriving old reading is ignored if a newer reading already exists (out-of-order data from Task 4).
6. A reading at 30% or above closes the vehicle's open battery alerts.
7. Driver phone notifications are not built. Alerts go to the existing alerts list that dispatch reads (GET /alerts/:vehicleId).

**What you built** — briefly, what does your implementation actually do,
given the assumptions above? (Point to the relevant files/endpoints; you
don't need to repeat code here.)

When a reading with batteryLevel arrives on POST /ingestion/sensor-telemetry, the reading is saved first, then BatteryAlertService (src/alerting/battery-alert.service.ts) decides whether to raise a `low-battery` alert with severity `warning` or `critical`. Alerts show up in GET /alerts/:vehicleId alongside offline alerts. If the alert check fails, the reading is still saved and the error is logged. Covered by 12 unit tests (battery-alert.service.spec.ts) and tested live: standard and priority vehicles, duplicates, escalation, recovery, and late readings.

---

## Task 6 — Documentation

(Write your onboarding-style doc for the part of the system you chose here,
or link to a separate file if you'd rather keep it there — just say which
file.)

I documented the sensor ingestion endpoint (POST /ingestion/sensor-telemetry) and the low-battery alerts that run after it. The doc is in a separate file: docs/sensor-ingestion.md.


---

## AI usage disclosure

Which tools did you use (if any), roughly what for, and where did you change
or reject what they gave you? A couple of honest sentences is plenty.

I used Claude Code throughout this assessment to explore the codebase, find the bugs, and write the code, tests, queries and Task 6 documentation. I didn't take its output as-is: I tested everything against the running app and real data, which caught a few mistakes that we then fixed. First, one of the tests for the overlapping sweep case succeeded on the erroneous code, thus this test became fixed before it first failed. Also, there was one test case proving that the sensor endpoint saved "batteryLevel": null as null, and this was corrected. Finally, one of the claims in the Task 6 document turned out to be incorrect when testing the API, and this claim was adjusted accordingly. The drift correction job's crash was left alone deliberately because fixing it would have allowed it to overwrite even more actual timestamps.
