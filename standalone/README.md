# Usher Seating Manager: standalone web app

The same app as the Claude artifact, running on Supabase. The artifact in the folder above stays the main copy.

## Environment variables

| Name | Value | Secret? |
|---|---|---|
| `SUPABASE_URL` | `https://<project>.supabase.co` | No |
| `SUPABASE_PUBLISHABLE_KEY` | starts with `sb_publishable_` | No |
| `SUPABASE_SHARED_EMAIL` | confirmed account email used by the shared-password screen (optional) | No |

The optional `SUPABASE_SHARED_EMAIL` removes the email field and lets everyone enter one shared account password. All password holders use that Supabase account and inherit its role. It is not a password stored in the site. With one shared account, what a phone can do follows the name picked on it (see "Levels on the shared password"). This is checked in the page, so it does not stop someone who knows the shared password from reaching the database directly. The values end up in the page, which is safe: the rules in the database decide who sees what.
Never use the secret key, the `service_role` key or the database password here. The build stops if the key is not a publishable one.

## Set up, once

1. **Database.** In Supabase, open SQL Editor, paste all of `supabase/migrations/20270101000000_usher_seating.sql` and run it. Then do the same with `20270102000000_seat_lock.sql`. It keeps the `wallpapers` bucket, limits it to 5 MB pictures, and adds a private `floor-plans` bucket.
2. **Your church and first leader.** In SQL Editor, with your own church name and email:
   ```sql
   with c as (insert into public.churches (name) values ('YOUR CHURCH') returning id)
   insert into public.team_emails (church_id, id, role) select id, lower('YOU@EXAMPLE.COM'), 'leader' from c;
   ```
3. **Email service.** In Authentication, Emails, SMTP Settings, add an email provider. Supabase's built-in email only reaches members of your Supabase organisation, at 2 emails an hour, so ushers could not confirm their accounts. The provider's password is stored in Supabase, never in this project.
4. **Hosting.** Any static host works. Folder `standalone`, build command `node build.mjs`, output folder `dist`, plus the two required variables above. Set the optional shared email to remove individual email entry. Needs Node 22 or later.
5. **Address.** In Authentication, URL Configuration, set Site URL to the address of the site and add the same address under Redirect URLs.
6. **First sign-in.** Open the site, create an account with the email from step 2, then Settings, First set-up. Add everyone else under "Who can sign in".

Keep **Confirm email** switched on. Membership is given by email address, so without it anyone could claim a listed address.

## Who can do what

| | Viewer | Usher | Leader |
|---|---|---|---|
| Seats, sessions, layouts, electives, which seats are reserved | See | See | See |
| Mark seats, call for help, count electives, add wallpaper | | Yes | Yes |
| Names on reserved seats, teams, name lists | | See | Change |
| Sessions, layouts, reserving, floor plans, emails, passwords | | | Change |

Someone not on the email list sees nothing, and nobody sees another church. The usher core password in the app works as before, on top of the Leader role.

### Levels on the shared password

Opening a gathering on a phone with no name asks who you are.

| Name picked | Password asked | Gets |
|---|---|---|
| Anyone else, or skipped | none | Seats, help calls, today's team |
| A People Work name | People Work password | The above, plus editor mode |
| A Supervisor, Leader, Asst Leader or Core name | Usher Core password | Everything, including layouts, adding and deleting gatherings, and every password |

## Two people, one seat

Seats can only be saved through `mark_seats()` and `reserve_seats()` in the database. Each save says which version of the seat was on that screen. Saves for one session take turns, so the second person is refused and told. After a change, that one seat ignores other phones for a second; other seats are not affected. Lists, teams and special seats are saved only if nobody else saved in between, otherwise the change is made again on the newest copy.

## Tests (local only)

- `node tests/app.test.mjs`: the interface.
- `node tests/rules.test.mjs`: access rules and seat conflicts, needs a local Supabase (`npx supabase start`).
- `node tests/browser.test.mjs`: the built page in real browsers, same.
