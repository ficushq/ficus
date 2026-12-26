# PostgreSQL major versions: upgrade notes

For people who host Ficus themselves and let Ficus run its own PostgreSQL container. If your `DATABASE_URL` points at a database you run yourself, or you use Ficus Cloud, nothing here applies.

## Release note

On 23 December 2026 the database image Ficus uses, `paradedb/paradedb:latest`, moved from PostgreSQL 18 to PostgreSQL 19. PostgreSQL cannot open data written by another major version. **If your database container was removed and created again after that date with the new image, PostgreSQL restarts in a loop and Ficus cannot reach its database. Your data is not lost.** The image notices the older data and refuses to start.

A container that was only stopped and started, or a machine that was only rebooted, is not affected.

What changes with this release:

- Ficus looks at the data first and starts the PostgreSQL version that data belongs to. An install on 18 stays on 18; an install first created on 19 stays on 19.
- New installs get PostgreSQL 18. It is the version Ficus has been run and tested on, while 19 is in its first release. Ficus is tested on both.
- If Ficus cannot tell which version is right, it stops and says so instead of starting an empty database.

You do not need to do anything unless your database is restarting in a loop. In that case, follow the next section.

## PostgreSQL restarts in a loop

**Never delete the volume.** Only the container has to go.

The container and volume names depend on how Ficus was installed:

| Installed with                           | Container                | Volume                        |
| ---------------------------------------- | ------------------------ | ----------------------------- |
| `ficus server setup`, or Docker Compose  | `postgres-ficus`         | `ficus_postgres-data`         |
| `ficus server setup --instance <label>`  | `postgres-ficus-<label>` | `ficus-<label>_postgres-data` |
| `scripts/setup/setup-host.sh` (a server) | `ficus-postgres`         | `ficus-pgdata`                |

Set the names once. The commands below use them:

```bash
CONTAINER=postgres-ficus
VOLUME=ficus_postgres-data
```

1. Confirm the cause. The log says `there appears to be PostgreSQL data in:` followed by a directory such as `/var/lib/postgresql/18/docker`:

   ```bash
   docker logs --tail 30 "$CONTAINER"
   ```

2. Ask the volume which version it holds. This only reads:

   ```bash
   docker run --rm --user 0 --entrypoint sh -v "$VOLUME":/volume:ro paradedb/paradedb:latest-pg18 \
     -c 'cd /volume && grep -H . PG_VERSION data/PG_VERSION */docker/PG_VERSION 2>/dev/null'
   ```

   `18/docker/PG_VERSION:18` means PostgreSQL 18. If it prints more than one line, go to [A volume with two databases](#a-volume-with-two-databases).

3. Remove the container and keep the volume:

   ```bash
   docker rm -f "$CONTAINER"
   ```

4. Update Ficus to this release and start it the way you normally do: `ficus server start`, `bun run start`, or the same `setup-host.sh` command you installed with. Ficus creates the container again with the version from step 2.

If you cannot update yet, make the old tag name mean the right version on this machine before you start Ficus. With PostgreSQL 18 data:

```bash
docker pull paradedb/paradedb:latest-pg18
docker tag paradedb/paradedb:latest-pg18 paradedb/paradedb:latest
```

This lasts until someone pulls `paradedb/paradedb:latest` again, so update when you can.

## How Ficus chooses the version

A new or empty volume gets the version in `.postgres-version`. A volume with data gets the image of the version that wrote it, `paradedb/paradedb:latest-pg<version>`. This holds for `ficus server setup` and `start`, `setup-host.sh`, and `bun run start`, `reload` and `docker:up`.

Plain `docker compose up` cannot choose an image. It runs a short check first and stops with an error when the version does not match; `docker compose logs postgres-version-check` shows why. Use `bun run docker:up`, or name the image in `.env`:

```bash
FICUS_POSTGRES_IMAGE=paradedb/paradedb:latest-pg19
```

## A volume with two databases

The PostgreSQL 18 and 19 images do not start an empty database when they see each other's data. It can still have happened by hand, for example with an image of PostgreSQL 17 or older, or after files in the volume were moved.

**How to notice it.** Ficus suddenly behaves like a new install: it asks you to create the first admin, and squads and conversations are gone. The command in step 2 above prints more than one line. If it prints one line but Ficus is still empty, the old data may be in another volume: look through `docker volume ls` and run the command for each candidate.

**How to get the old data back.** These steps delete neither database. They put one of them aside.

1. Stop Ficus (`ficus server stop`; on a server, `sudo systemctl stop ficus-api ficus-worker`), then remove the container and keep the volume:

   ```bash
   docker stop "$CONTAINER" && docker rm "$CONTAINER"
   ```

2. Copy the whole volume, so every later step can be undone:

   ```bash
   docker volume create "$VOLUME-both"
   docker run --rm --user 0 --entrypoint sh -v "$VOLUME":/from:ro -v "$VOLUME-both":/to \
     paradedb/paradedb:latest-pg18 -c 'cp -a /from/. /to/ && diff -r /from /to && echo copied'
   ```

   Continue only if it prints `copied`.

3. Decide which database is the one you want. It is usually the older version, and usually the larger one:

   ```bash
   docker run --rm --user 0 --entrypoint sh -v "$VOLUME":/volume:ro paradedb/paradedb:latest-pg18 \
     -c 'du -sh /volume/*/docker; ls -ld --time-style=long-iso /volume/*/docker/base'
   ```

4. Put the other one aside, inside the volume. This example keeps 18 and puts 19 aside:

   ```bash
   docker run --rm --user 0 --entrypoint sh -v "$VOLUME":/volume \
     paradedb/paradedb:latest-pg18 -c 'mkdir -p /volume/other && mv /volume/19 /volume/other/'
   ```

5. Start Ficus. It now finds one version and opens it. Check that your squads and conversations are back.

To look at what was written to the other database, open the copy in a separate container. This starts 19 from the copy, without touching Ficus:

```bash
docker run --rm --user 0 --entrypoint sh -v "$VOLUME-both":/volume \
  paradedb/paradedb:latest-pg18 -c 'mkdir -p /volume/other && mv /volume/18 /volume/other/'
docker run -d --name ficus-other-database -v "$VOLUME-both":/var/lib/postgresql paradedb/paradedb:latest-pg19
docker exec -it ficus-other-database psql -U postgres -d ficus
```

Ficus does not merge two databases. Keep the copy until you are sure you need nothing from it.

## Move to a new major version

Ficus never does this for you. There is no need to move while your version is supported: PostgreSQL 18 gets fixes until November 2030.

The steps write a backup, keep the old volume as a second copy, and load the backup into a new, empty volume. This example moves from 18 to 19. `DATABASE` is the name at the end of `DATABASE_URL`, and `PASSWORD` is the one in it. Run all steps in one terminal.

1. Set the names, and check that there is room for a second copy of the database (`docker system df -v` shows the size of the volume):

   ```bash
   CONTAINER=postgres-ficus
   VOLUME=ficus_postgres-data
   DATABASE=ficus
   PASSWORD=postgres
   OLD=18
   NEW=19
   PORT=$(docker port "$CONTAINER" 5432/tcp | head -n 1 | sed 's/.*://')
   ```

2. Stop Ficus and leave the database running: `ficus server stop`, or on a server `sudo systemctl stop ficus-api ficus-worker`.

3. Write the backup and check that it can be read:

   ```bash
   docker exec "$CONTAINER" pg_dump -U postgres -Fc --exclude-extension=postgis_tiger_geocoder "$DATABASE" > ficus-before-pg$NEW.dump
   docker exec -i "$CONTAINER" pg_restore --list < ficus-before-pg$NEW.dump | grep -c 'TABLE DATA'
   ```

   The second command prints the number of tables, not `0`. Copy the file to another machine. The backup leaves out `postgis_tiger_geocoder`: older images added this extension to every database, Ficus does not use it, and the PostgreSQL 19 image does not have it.

4. Stop PostgreSQL, remove the container, and copy the volume:

   ```bash
   docker stop "$CONTAINER" && docker rm "$CONTAINER"
   docker volume create "$VOLUME-pg$OLD"
   docker run --rm --user 0 --entrypoint sh -v "$VOLUME":/from:ro -v "$VOLUME-pg$OLD":/to \
     paradedb/paradedb:latest-pg$OLD -c 'cp -a /from/. /to/ && diff -r /from /to && echo copied'
   ```

   **Stop here unless it prints `copied`.** The next step deletes the original volume.

5. Replace the volume with an empty one and start the new version:

   ```bash
   docker volume rm "$VOLUME"
   docker run -d --name "$CONTAINER" --restart unless-stopped \
     -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD="$PASSWORD" \
     -p "127.0.0.1:$PORT:5432" -v "$VOLUME":/var/lib/postgresql paradedb/paradedb:latest-pg$NEW
   ```

   Wait until this answers several times in a row. PostgreSQL restarts once while it sets itself up:

   ```bash
   docker exec "$CONTAINER" psql -h 127.0.0.1 -U postgres -tAc 'SHOW server_version'
   ```

6. Load the backup:

   ```bash
   docker exec "$CONTAINER" createdb -U postgres -T template0 "$DATABASE"
   docker exec -i "$CONTAINER" pg_restore -U postgres --exit-on-error -d "$DATABASE" < ficus-before-pg$NEW.dump
   ```

   If it reports that an extension is not available, the new image lacks something your database has. Go back as described below; do not start Ficus on a half-loaded database.

7. Start Ficus and check your squads and conversations. Ficus finds the new version in the volume and stays on it.

**To go back**, stop Ficus, remove the container, and put the copy back. Anything written after the move is lost:

```bash
docker rm -f "$CONTAINER" && docker volume rm "$VOLUME" && docker volume create "$VOLUME"
docker run --rm --user 0 --entrypoint sh -v "$VOLUME-pg$OLD":/from:ro -v "$VOLUME":/to \
  paradedb/paradedb:latest-pg$OLD -c 'cp -a /from/. /to/ && diff -r /from /to && echo copied'
```

Then start Ficus. Keep the backup file and the `-pg18` volume until the new version has worked for a while.

## Changing the version for new installs

`.postgres-version` decides it. Change that file, then run `bun test ./postgres-version-gate.test.ts` in `.github`: it lists every copy that has to change with it. Changing it does not move an existing install.
