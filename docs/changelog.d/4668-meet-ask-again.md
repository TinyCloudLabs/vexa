- **Google Meet: ask to join again when Meet ends an unanswered request (TC-4668, port of upstream #2100).**
  Google Meet drops an unanswered join request after about 10 minutes, which previously ended bots
  whose `max_wait_for_admission` budget still had time left. The bot now asks to join again while
  that wait lasts (up to 3 requests, when at least 60 s of budget remain and the ended request was
  open for at least 120 s) and stops immediately on a host denial.
