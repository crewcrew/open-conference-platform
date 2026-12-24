import time

from django.core.management.base import BaseCommand

from ocp.comms.services import process_due
from ocp.firo.worker import tick


class Command(BaseCommand):
    help = "Send emails and refunds that are due and release expired checkout holds. Run every minute."

    def add_arguments(self, parser):
        parser.add_argument("--loop", action="store_true", help="Keep running, checking every 15 seconds.")

    def handle(self, *args, **options):
        while True:
            sent = process_due() + tick()
            if sent or not options["loop"]:
                self.stdout.write(f"Sent {sent} email(s).")
            if not options["loop"]:
                return
            time.sleep(15)
