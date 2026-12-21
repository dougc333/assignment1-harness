1) explain why 2 hop search. What is a bridge?


2) explain the different search modes
    monte carlo tree search
    greedy
    beam


1. Cardinal Sim Lab (Simulated Personas & Judge Workbench) — http://127.0.0.1:8765
cd /Users/dc/assignment1-harness
source ~/.zshrc
.venv/bin/python -m cs329z_hw1.simulation.server --port 8765

2. Multihop RAG Explorer — http://127.0.0.1:8766
cd /Users/dc/assignment1-harness
source ~/.zshrc
.venv/bin/python dev/rag_server.py --port 8766

3. RAG Search Strategy Lab (Greedy / Beam / MCTS) — http://127.0.0.1:8767

cd /Users/dc/assignment1-harness
source ~/.zshrc
.venv/bin/python dev/search_lab_server.py --port 8767