"""Admin accounts for the viewer.

    python manage.py admin <username>      create an admin or change its password
    python manage.py remove <username>     delete an admin
    python manage.py list                  list admins
"""
import getpass
import sys

from server import USERS_FILE, hash_password, read_json, write_json


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    cmd = sys.argv[1]
    users = read_json(USERS_FILE, {})
    if cmd == "list":
        print("\n".join(users) or "(none)")
    elif cmd == "admin" and len(sys.argv) == 3:
        pw = getpass.getpass("Password (at least 8 characters): ")
        if len(pw) < 8:
            sys.exit("Password too short.")
        if getpass.getpass("Repeat password: ") != pw:
            sys.exit("Passwords do not match.")
        users[sys.argv[2]] = hash_password(pw)
        write_json(USERS_FILE, users)
        print(f"Saved admin '{sys.argv[2]}'.")
    elif cmd == "remove" and len(sys.argv) == 3:
        users.pop(sys.argv[2], None)
        write_json(USERS_FILE, users)
        print("Removed.")
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
