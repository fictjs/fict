---
'@fictjs/runtime': patch
'fict': patch
---

Keep the previous subscription values for effects waiting behind urgent updates or a thrown error. Their cleanups now see the values they opened, including when disposal happens before the queue resumes.
