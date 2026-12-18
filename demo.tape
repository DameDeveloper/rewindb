# Records the 10-second terminal demo:  vhs demo.tape  →  demo.gif
# Before publishing to npm: run `npm run build && npm link` first and change the Type line to "rewindb --demo".

Output demo.gif

Set Shell "bash"
Set FontSize 18
Set Width 1200
Set Height 620
Set Padding 24
Set TypingSpeed 60ms
Set Theme "Catppuccin Mocha"

# Let the shell finish starting, or the first keystroke is lost.
Hide
Sleep 1s
Show

Type "npx rewindb --demo"
Sleep 400ms
Enter

# Requests stream in, the buggy cleanup wipes 4 rows, rewindb rewinds them.
Sleep 7s

# Hold the final frame so people can read it.
Sleep 3s
