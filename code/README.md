# code

The product code lives here: the thing this project makes. `src/` holds the code and `test/` its tests. The
greeting module is a sample so there is one real file to practise on; replace it with your own.

Everything under `code/` is governed (`qms/project.json`), so a change to it goes through a change record.
Scope each change to the files it touches, then prove the work by letting the engine run the tests:

```sh
./franken open --title "Greet visitors by name" --reason "<why>" --scope code/src/greeting.mjs --scope code/test/greeting.test.mjs
./franken evidence run CR-0001 --covers R1 -- node --test code/test/
```

Run the tests yourself with `node --test code/test/`. The engine's own tests (`npm test`) do not include them.
