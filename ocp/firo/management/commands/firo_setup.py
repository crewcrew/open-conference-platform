import json
from pathlib import Path

from django.conf import settings
from django.core.management.base import BaseCommand, CommandError
from django.db import transaction
from django.urls import reverse
from django.utils.text import slugify

from ocp.accounts.models import Organization
from ocp.firo import services
from ocp.firo.engine import engine
from ocp.firo.links import absolute
from ocp.firo.models import Season


class Command(BaseCommand):
    help = "Create a Firo season and give its first event lead access. Safe to run again."

    def add_arguments(self, parser):
        parser.add_argument("slug", help="The last part of the web address, such as 2027")
        parser.add_argument("--name", help="What people see, such as Firo")
        parser.add_argument("--organization", help="Slug of the organization that runs it. Created if it does not exist.")
        parser.add_argument("--lead-name")
        parser.add_argument("--lead-email")
        parser.add_argument("--reply-to", help="Where replies to emails go")
        parser.add_argument("--load", help="A file from “Download everything” to start from")
        parser.add_argument("--sample", action="store_true", help="Fill it with a made-up season. Development only.")

    def handle(self, *args, **options):
        slug = slugify(options["slug"])
        if not slug:
            raise CommandError("Give a slug made of letters and numbers.")
        if options["sample"] and not settings.DEBUG:
            raise CommandError("The sample season is for development only.")
        if bool(options["lead_name"]) != bool(options["lead_email"]):
            raise CommandError("Give both --lead-name and --lead-email.")
        try:
            with transaction.atomic():
                season = self.season(slug, options)
                if options["sample"]:
                    services.load(season, engine.sample(services.stamp()))
                if options["load"]:
                    services.load(season, self.rows(options["load"]))
                if options["lead_email"]:
                    services.system(season, "team.first", {"name": options["lead_name"], "email": options["lead_email"]})
        except services.FiroError as error:
            raise CommandError(str(error)) from error
        self.stdout.write(f"{season.name} is at {absolute(reverse('firo:app', args=[season.slug]))}")
        if options["lead_email"]:
            self.stdout.write(f"{options['lead_name']} can sign in there with {options['lead_email']}.")

    def season(self, slug, options):
        season = Season.objects.filter(slug=slug).first()
        if season is None:
            if not options["organization"]:
                raise CommandError("Give --organization for a new season.")
            organization, _ = Organization.objects.get_or_create(
                slug=slugify(options["organization"]), defaults={"name": options["organization"], "contact_email": options["reply_to"] or options["lead_email"] or ""}
            )
            season = Season(slug=slug, organization=organization, name=options["name"] or "Firo")
        if options["name"]:
            season.name = options["name"]
        if options["reply_to"]:
            season.reply_to = options["reply_to"]
        season.save()
        return season

    def rows(self, path):
        try:
            records = json.loads(Path(path).read_text(encoding="utf-8"))["records"]
            return [{"c": c, "id": r["id"], "e": r.get("eventId") or "", "body": json.dumps(r, ensure_ascii=False)} for c, group in records.items() for r in group.values()]
        except (OSError, ValueError, KeyError, AttributeError, TypeError) as error:
            raise CommandError("That file is not a Firo download.") from error
